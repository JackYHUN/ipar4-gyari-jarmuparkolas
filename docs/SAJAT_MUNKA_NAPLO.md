# Fejlesztési és ellenőrzési napló

A napló a projekt ténylegesen rögzített fejlesztési lépéseit, verzióit és mérési eredményeit foglalja össze. A dátumok a Git-előzményekből, az eredmények a megőrzött vizsgálatokból származnak. A fejlesztés, dokumentálás és az automatizált vizsgálatok AI-támogatással készültek.

## A fejlesztés menete

| Dátum | Elvégzett fejlesztés | Azonosító |
| --- | --- | --- |
| 2026.10.20. | A determinisztikus parkolási modell, az egységtesztek és az önálló projekt kialakítása. | 5d5a0ac, 71c4d2c |
| 2026.10.22. | A védelmi megállások okonkénti időmérésének bevezetése. | e769884 |
| 2026.10.23. | MQTT-megfigyelői felület és kézi háttérjármű-elhelyezés. | ccb2c1e |
| 2026.10.28. | A kézzel foglalt parkolóhelyek MQTT-n keresztüli felszabadítása. | a40e6c5 |
| 2026.11.12. | Az önálló parkolási folyamat és a kommunikáció helyreállításának továbbfejlesztése; kézi műveletek egyeztetése újrafoglalás előtt. | 8e1fed8, f00f9f4 |
| 2026.11.26. | A telemetria és vezérlés feliratkozási QoS-szintjének szétválasztása, az állapotmásolás csökkentése és reprodukálható automatikus ellenőrzés. | 8df0685, 5d2e024 |
| 2026.11.26. | A mérés rövid blokkokra alakítása, 20 ms-os lekérdezési szünet, friss állapot megkövetelése. | 6a30094 |

## Ellenőrzések és döntések

A november 26-i regresszióban 46 Python-teszt, 21 MQTT/HTTP-integrációs próba (38 feltétel), 32 felületi ellenőrzés és a Chromium-próba sikeres volt. A parkolási modellkampányban mind a 30 szabad célhelyes próba nyugtázott parkolással zárult.

A késleltetésvizsgálat két próbája megszakadt. Az elsőben a terhelési ablak a parkolás befejezése miatt érvénytelenné vált; a másodikban az adatút elavult. A részadatok nem kerültek a végleges mintába. A módosított mérési módszer 30 teljes párja és 120 elemzett művelete ellenőrzött. A korábbi, eltérő forrású és feltételű 720 műveletet külön kell értelmezni.

Az R32-es mintavideó két korábbi MQTT-futásból készült. A saját végleges felvétel ettől külön kezelendő.

A hat páros kiegészítő kampányban 24 új művelet került elemzésre. Az átlagos páros különbség 315,53 ms, a nyers adatok és az újraszámítás egyeznek. Részletek: KIEGESZITO_MERES.md.

## Személyes hozzájárulás és a felhasznált segítség

Pócza Dávid saját működési próbával ellenőrizte a rendszert, külön is lefuttatta a tízpáros, húszfutásos zebrapróbát, és ő állította össze a kiegészítő jegyzőkönyvet. A jegyzőkönyvben megadta a megállás, a továbbindulás és a P01-nyugta ellenőrzési feltételeit, és egy konkrét MQTT-naplópéldával mutatta be az eseménysort. A jegyzőkönyv táblázata a csomaghoz archivált futásazonosítókra vonatkozik. A külön ismétlés adatsorát csak a hozzá tartozó naplókkal lehet ezekhez hozzárendelni. A témaválasztást oktatói jóváhagyás előzte meg.

## Munkalap egy későbbi saját vizsgálathoz

Az alábbi táblázat üres munkalap, nem elvégzett mérés. A futás előtt rögzítsd a hipotézist és az azonos feltételeket, utána a tényleges megfigyeléseket. Az exportált fájlokat őrizd meg.

Dátum, használt Git-commit, konfiguráció:

Hipotézis, rögzített feltételek, gyalogosjel időzítése:

| Mért adat | Zavarmentes futás | Gyalogosjeles futás |
| --- | --- | --- |
| Futásazonosító | | |
| Kiosztott parkolóhely | | |
| Átadás modellideje (s) | | |
| Nyugtázott parkolás modellideje (s) | | |
| Teljes parkolási idő (s) | | |
| Gyalogos miatti állásidő (s) | | |
| MQTT/CSV-export elérési helye | | |

Saját megfigyelés és eltérés a hipotézistől:

Melyik következtetés támasztható alá a naplóval, és mi maradt bizonytalan?

Az esetleges sikertelen futás és a ténylegesen igénybe vett segítség:
