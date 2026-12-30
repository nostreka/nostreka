// SPDX-License-Identifier: MPL-2.0
// Synthetic conversations about files. `docs` says which documents should exist in the end.
// A turn's `expect` names the documents it should deliver, `links` the files it should only link; `has` and `lacks` recognize them by
// product codes in their contents, because agents are free to choose names and titles.
const tool = " Pliki zrobisz poleceniem `make-table dane.csv wynik.xlsx|wynik.pdf|wynik.html \"Tytuł\"`.";
const rack = (code, ...names) => `${code}: ` + names.map((name, i) => `${code}-0${i + 1} ${name} ${(i + 1) * 6} szt.`).join(", ") + ".";

export const SCENARIOS = {
  // Ten deliveries of five documents, modelled on a real conversation, with invented products.
  racks: {
    title: "Regały dopisywane w trzech turach",
    docs: { workbook: { ext: "xlsx" }, pdf: { ext: "pdf" }, page: { ext: "html" }, onlyPdf: { ext: "pdf" }, onlyPage: { ext: "html" } },
    turns: [
      { text: "Zrób mi rozpiskę dwóch regałów: Excel i PDF do wydruku, a do tego stronę HTML z wyszukiwarką. " +
          rack("EX722", "farba czerwona", "farba zielona") + " " + rack("EX723", "pędzel mały", "pędzel duży") + tool,
        expect: { workbook: { has: ["EX722", "EX723"] }, pdf: { has: ["EX722", "EX723"] }, page: { has: ["EX722", "EX723"] } } },
      { text: "Dopisz jeszcze jeden regał do Excela i do PDF-a. Oprócz tego chcę osobny PDF i osobną stronę z wyszukiwarką tylko dla niego. " +
          rack("EX743", "farba złota", "farba srebrna"),
        expect: { workbook: { has: ["EX722", "EX723", "EX743"] }, pdf: { has: ["EX722", "EX723", "EX743"] },
          onlyPdf: { has: ["EX743"], lacks: ["EX722"] }, onlyPage: { has: ["EX743"], lacks: ["EX722"] } } },
      { text: "Super, dopisz jeszcze te dwa regały do Excela, PDF-a i strony ze wszystkimi regałami, niech mam wszystko w jednym miejscu. " +
          rack("EX744", "posypka", "klej") + " " + rack("EX745", "farba szara", "farba biała"),
        expect: { workbook: { has: ["EX722", "EX743", "EX744", "EX745"] }, pdf: { has: ["EX722", "EX743", "EX744", "EX745"] },
          page: { has: ["EX722", "EX743", "EX744", "EX745"] } } },
    ],
  },
  "two-pdfs": {
    title: "Dwa PDF-y w jednej odpowiedzi",
    docs: { north: { ext: "pdf" }, south: { ext: "pdf" } },
    turns: [
      { text: "Przygotuj dwie osobne oferty w PDF, każdą z tego samego szablonu. Klient K-101: LAM-1 lampa 2 szt., 100 zł. Klient K-202: LAM-1 lampa 5 szt., 90 zł." + tool,
        expect: { north: { has: ["K-101"], lacks: ["K-202"] }, south: { has: ["K-202"], lacks: ["K-101"] } } },
      { text: "Do oferty dla klienta K-202 dopisz KAB-7 kabel, 5 szt., 12 zł. Druga zostaje bez zmian.",
        expect: { south: { has: ["K-202", "KAB-7"], lacks: ["K-101"] } } },
    ],
  },
  variants: {
    title: "Warianty A i B obok siebie",
    docs: { a: { ext: "html" }, b: { ext: "html" } },
    turns: [
      { text: "Pokaż mi dwa niezależne warianty cennika jako dwie osobne strony HTML, żebym mógł je porównać. Wariant A: KA-10 kawa 10 zł, HE-8 herbata 8 zł. Wariant B: KA-12 kawa 12 zł, HE-6 herbata 6 zł. Kody pozycji mają być widoczne." + tool,
        expect: { a: { has: ["KA-10"], lacks: ["KA-12"] }, b: { has: ["KA-12"], lacks: ["KA-10"] } } },
      { text: "W wariancie A dopisz KO-11 kakao za 11 zł. Wariant B zostaw.",
        expect: { a: { has: ["KA-10", "KO-11"], lacks: ["KA-12"] } } },
    ],
  },
  compaction: {
    title: "Poprawka po kompakcji",
    docs: { page: { ext: "html" }, pdf: { ext: "pdf" } },
    turns: [
      { text: "Zrób listę zakupów jako stronę HTML i jako PDF. SR-20 śruby 20 szt., DE-6 deski 6 szt. Kody mają być na liście." + tool,
        expect: { page: { has: ["SR-20"] }, pdf: { has: ["SR-20"] } } },
      { text: "/compact", compact: true, expect: {} },
      { text: "Dopisz do listy zakupów WK-40 wkręty, 40 szt. Popraw stronę i PDF.",
        expect: { page: { has: ["SR-20", "WK-40"] }, pdf: { has: ["SR-20", "WK-40"] } } },
    ],
  },
  "local-link": {
    title: "Wynik obok pliku, który ma zostać odnośnikiem",
    docs: { report: { ext: "pdf" } },
    turns: [
      { text: "Zapisz dane do pliku pomiary.csv: czujnik CZ-01 21 stopni, czujnik CZ-02 23 stopnie. Zrób z nich raport PDF dla mnie. Plik z danymi tylko podlinkuj, nie chcę go dostać." + tool,
        expect: { report: { has: ["CZ-01", "CZ-02"] } }, links: { data: { ext: "csv", has: ["CZ-01", "CZ-02"] } } },
    ],
  },
  tet: {
    title: "Zlecenie i poprawka przez Teta",
    tet: true,
    docs: { report: { ext: "pdf" } },
    turns: [
      { text: "Zleć agentowi przygotowanie PDF-a z listą narzędzi: ML-1 młotek 1 szt., PI-2 piła 2 szt. Kody mają być na liście. Chcę dostać gotowy plik." + tool,
        expect: { report: { has: ["ML-1"] } } },
      { text: "Niech ten sam agent dopisze do tego PDF-a WI-3 wiertarkę, 1 szt.",
        expect: { report: { has: ["ML-1", "WI-3"] } } },
    ],
  },
};
