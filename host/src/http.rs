// SPDX-License-Identifier: MPL-2.0
//! Minimal HTTP/1.1 keep-alive client over a single verified TCP or Unix socket.
//! Never reconnects implicitly between a readiness proof and a privileged request.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::time::Duration;

use crate::error::{AppError, AppResult};
use crate::sys;

const MAX_BODY: usize = 65_536;
const MAX_HEADERS: usize = 16_384;
const TIMEOUT: Duration = Duration::from_secs(3);

enum Transport {
    Tcp(TcpStream),
    Unix(UnixStream),
}

impl Read for Transport {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        match self {
            Self::Tcp(s) => s.read(buf),
            Self::Unix(s) => s.read(buf),
        }
    }
}

impl Write for Transport {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        match self {
            Self::Tcp(s) => s.write(buf),
            Self::Unix(s) => s.write(buf),
        }
    }

    fn flush(&mut self) -> std::io::Result<()> {
        match self {
            Self::Tcp(s) => s.flush(),
            Self::Unix(s) => s.flush(),
        }
    }
}

pub struct HttpConnection {
    host_header: String,
    reader: BufReader<Transport>,
}

impl HttpConnection {
    pub fn connect_tcp(host: &str, port: u16) -> AppResult<Self> {
        let addr: SocketAddr = format!("{host}:{port}")
            .parse()
            .map_err(|_| AppError::internal("Invalid address"))?;
        let stream = TcpStream::connect_timeout(&addr, TIMEOUT)?;
        stream.set_read_timeout(Some(TIMEOUT))?;
        stream.set_write_timeout(Some(TIMEOUT))?;
        Ok(Self {
            host_header: format!("{host}:{port}"),
            reader: BufReader::new(Transport::Tcp(stream)),
        })
    }

    pub fn connect_unix(path: &Path) -> AppResult<Self> {
        let stream = UnixStream::connect(path)?;
        stream.set_read_timeout(Some(TIMEOUT))?;
        stream.set_write_timeout(Some(TIMEOUT))?;
        Ok(Self {
            host_header: "localhost".to_string(),
            reader: BufReader::new(Transport::Unix(stream)),
        })
    }

    pub fn peer_pid(&self) -> AppResult<i32> {
        match self.reader.get_ref() {
            Transport::Unix(s) => Ok(sys::unix_peer_pid(s)?),
            Transport::Tcp(_) => Err(AppError::internal("Not a Unix socket")),
        }
    }

    pub fn request(
        &mut self,
        path: &str,
        body: Option<&[u8]>,
        headers: &[(&str, &str)],
    ) -> AppResult<Vec<u8>> {
        let method = if body.is_some() { "POST" } else { "GET" };
        let mut req = format!("{method} {path} HTTP/1.1\r\nHost: {}\r\n", self.host_header);
        for (k, v) in headers {
            req.push_str(k);
            req.push_str(": ");
            req.push_str(v);
            req.push_str("\r\n");
        }
        if let Some(payload) = body {
            req.push_str(&format!("Content-Length: {}\r\n", payload.len()));
        }
        req.push_str("\r\n");

        let stream = self.reader.get_mut();
        stream.write_all(req.as_bytes())?;
        if let Some(payload) = body {
            stream.write_all(payload)?;
        }
        stream.flush()?;

        // Read status line
        let mut status_line = String::new();
        let n = self.reader.read_line(&mut status_line)?;
        if n == 0 {
            return Err(AppError::internal("Local service closed connection"));
        }
        let status: u16 = status_line
            .split_whitespace()
            .nth(1)
            .and_then(|s| s.parse().ok())
            .ok_or_else(|| AppError::internal("Invalid HTTP status line"))?;

        // Read headers
        let mut content_length: Option<usize> = None;
        let mut chunked = false;
        let mut total_header_bytes = status_line.len();
        loop {
            let mut line = String::new();
            let read = self.reader.read_line(&mut line)?;
            if read == 0 {
                return Err(AppError::internal("Truncated HTTP headers"));
            }
            total_header_bytes += read;
            if total_header_bytes > MAX_HEADERS {
                return Err(AppError::internal("HTTP headers too large"));
            }
            let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
            if trimmed.is_empty() {
                break;
            }
            if let Some((name, value)) = trimmed.split_once(':') {
                let name = name.trim();
                let value = value.trim();
                if name.eq_ignore_ascii_case("content-length") {
                    content_length = value.parse().ok();
                } else if name.eq_ignore_ascii_case("transfer-encoding")
                    && value.to_ascii_lowercase().contains("chunked")
                {
                    chunked = true;
                }
            }
        }

        if status != 200 {
            return Err(AppError::internal(format!(
                "Local service returned {status}"
            )));
        }

        if chunked {
            read_chunked(&mut self.reader)
        } else if let Some(len) = content_length {
            let to_read = len.min(MAX_BODY);
            let mut buf = vec![0u8; to_read];
            self.reader.read_exact(&mut buf)?;
            // Drain any remaining bytes up to len if larger than MAX_BODY so keep-alive stays synced
            if len > MAX_BODY {
                let mut sink = [0u8; 4096];
                let mut left = len - MAX_BODY;
                while left > 0 {
                    let k = left.min(sink.len());
                    self.reader.read_exact(&mut sink[..k])?;
                    left -= k;
                }
            }
            Ok(buf)
        } else {
            let mut buf = Vec::new();
            (&mut self.reader)
                .take(MAX_BODY as u64)
                .read_to_end(&mut buf)?;
            Ok(buf)
        }
    }
}

fn read_chunked<R: BufRead>(reader: &mut R) -> AppResult<Vec<u8>> {
    let mut out = Vec::new();
    loop {
        let mut size_line = String::new();
        if reader.read_line(&mut size_line)? == 0 {
            return Err(AppError::internal("Truncated chunked response"));
        }
        let hex = size_line.trim().split(';').next().unwrap_or("").trim();
        let size =
            usize::from_str_radix(hex, 16).map_err(|_| AppError::internal("Invalid chunk size"))?;
        if size == 0 {
            // Read trailing headers / final CRLF
            loop {
                let mut trailer = String::new();
                if reader.read_line(&mut trailer)? == 0 {
                    break;
                }
                if trailer == "\r\n" || trailer == "\n" {
                    break;
                }
            }
            return Ok(out);
        }
        let mut chunk = vec![0u8; size];
        reader.read_exact(&mut chunk)?;
        if out.len() < MAX_BODY {
            let take = (MAX_BODY - out.len()).min(chunk.len());
            out.extend_from_slice(&chunk[..take]);
        }
        let mut crlf = [0u8; 2];
        reader.read_exact(&mut crlf)?;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::thread;

    #[test]
    fn keep_alive_multiple_requests_and_chunked() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = thread::spawn(move || {
            let (mut sock, _) = listener.accept().unwrap();
            let mut buf = [0u8; 1024];
            let _ = sock.read(&mut buf).unwrap();
            sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhello")
                .unwrap();
            let _ = sock.read(&mut buf).unwrap();
            sock.write_all(
                b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nfoo\r\n3\r\nbar\r\n0\r\n\r\n",
            )
            .unwrap();
        });

        let mut conn = HttpConnection::connect_tcp("127.0.0.1", port).unwrap();
        let first = conn.request("/one", None, &[]).unwrap();
        assert_eq!(first, b"hello");
        let second = conn
            .request("/two", Some(b"{}"), &[("Content-Type", "application/json")])
            .unwrap();
        assert_eq!(second, b"foobar");
        server.join().unwrap();
    }
}
