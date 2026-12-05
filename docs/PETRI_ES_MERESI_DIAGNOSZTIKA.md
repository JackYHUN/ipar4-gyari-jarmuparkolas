# Petri-hálós folyamatellenőrzés és válaszidő-diagnosztika

A diagnosztika olvassa a szimulátor exportjait, de nem avatkozik be az MQTT-adatútba vagy a járművezérlésbe. A nyomvonal- és a mintaingadozás-elemzés az alap Python 3.12-vel is fut. A teljes kampány válaszidő-ellenőrzéséhez és a tesztekhez a projekt telepített függőségei is kellenek. A parancsokat a projekt gyökeréből, a README-ben megadott virtuális környezet Pythonjával futtasd:

```powershell
.\.venv\Scripts\python.exe -m tools.parking_evidence trace "C:\utvonal\mqtt.jsonl"
.\.venv\Scripts\python.exe -m tools.parking_evidence trace "C:\utvonal\teljes-mqtt.jsonl" --require-complete --expected-cars 3 --output nyomvonal.json
.\.venv\Scripts\python.exe -m tools.parking_evidence latency "C:\utvonal\operations.jsonl" --output valaszido.json
.\.venv\Scripts\python.exe -m unittest tests.test_parking_evidence -v
```

A `--output` új fájlt hoz létre, nem ír felül korábbi eredményt. Enélkül a JSON a szabványos kimenetre kerül. A kimenet tartalmazza a bemeneti fájl SHA-256 lenyomatát. A projekt nyilvános forrása a teszteket tartalmazza, a mellékelt kampányadatok a beadási csomagból érhetők el.

## Petri-háló

| Esemény (tranzíció) | Bemeneti hely | Kimeneti hely |
|---|---|---|
| `dispatched` | `idle` | `dispatched` |
| `parking_granted` | `dispatched` | `reserved` |
| `parking_report` | `reserved` | `reported` |
| `parked` | `reported` | `confirmed` |
| Ismételt `parking_report` | `reported` | `reported` |

A [háló ábrája](parking-petri.dot) futás- és járműazonosítónként értendő. A tranzíció mindig egy tokent fogyaszt és egyet hoz létre. A foglalási azonosítók a foglalástól a lezárásig nem változhatnak. Egy helyet egy futásban legfeljebb egy autonóm jármű foglalhat a modellben. A kézi feltöltés és törlés a háló határán kívül van. Azonos MQTT-üzenet ismételt beérkezése nem mozdítja tovább a tokent; azonos azonosítóhoz eltérő vizsgált tartalom hibát jelez.

A megfigyelő külön listázza az érzékelő- vagy kapcsolatkimaradás miatti megállást, a késői gyalogosjelet, a parkolási hibát és az ismételt foglalásegyeztetést. Ezek diagnosztikai megfigyelések, nem önmagukban szabályszegések. A megfigyelő az export sorrendjében vizsgálja a rekordokat. Egy megszakított vagy hiányos export nem igazolja a teljes folyamatot. Alapesetben a nyomvonal részfutásként is vizsgálható. Ha minden tervezett autó lezárását igazolni kell, használd a teljes MQTT JSONL-exportot, és add meg a futásban ténylegesen beállított autószámot, például: `--require-complete --expected-cars 3`. A szigorú mód csak egy futás egyező világállapotával és minden tervezett autó visszaigazolásával sikeres; egy export, amelyben a későbbi autók még nem jelentek meg, nem minősül teljesnek.

A vizsgálat nem teljes állapottér-bejárás, nem hitelesíti a nyers adat eredetét a fájl SHA-256 lenyomatán túl, és nem verifikál fizikai járműbiztonságot. A diagnosztikát a teljes futás elejétől exportált naplóval használd.

## Válaszidő-ingadozás

A parancs a kampány `observed_consistency_ms` értékeit dolgozza fel, a bemelegítéseket kizárja. A megfigyelt válaszidő a művelet kezdeményezésétől a konzisztens megfigyelői állapot első sikeres lekérdezéséig tart, így nem puszta hálózati késleltetés. Az egyes feltételek P50, P95 és P95–P50 mutatója műveletszintű, leíró statisztika, lineárisan interpolált mintakvantilissel. A páros elemzés továbbra is futásonkénti mediánokon alapul; a műveleteket nem kezeli független kísérleti ismétlésként. A parancssori mód a teljes, kibontott kampányt ellenőrzi a fájljegyzékkel, a tervvel és a nyers állapotadatokkal, mielőtt statisztikát közöl. Az önmagában átadott operations.jsonl, a hiányos mintasor és a módosított adat nem elegendő. Történeti forrásverzió megengedett; az eltérő forrásfájlokat a kimenet külön felsorolja.

Tananyag: [Ipar 4.0, diszkrét események/Petri-hálók és ipari hálózatok](https://www.unigaku.com/courses/industry-40/).

## Egymást követő MQTT-minták késleltetésének változása

Ez a mutató nem a fenti teljes kezelői válaszidő P95–P50 különbsége. Kizárólag az r8 kampány mind a 30 futó, 4× ágának `world` állapotüzeneteiből dolgozik, a 0. modellidő nélkül. Egy futáson belül az egymást követő 0,1 modellmásodperces lépések első elfogadott mintájához számítja a megfigyelt késleltetések abszolút különbségét: `|L_i − L_(i−1)|`. Az azonos modelllépéshez tartozó ismétlések nem alkotnak új párt, és hiányzó lépésen nem hidal át.

A küldéskori és fogadó callbackbeli monoton órából képzett késleltetés a helyi MQTT-adatutat és a kliensütemezést is lefedi. Ez az RFC 5481 különbség-elvét alkalmazó **abszolút alkalmazásoldali** mutató, nem szabványos IP-rétegű mérés. Referencia: A. Morton és B. Claise, *Packet Delay Variation Applicability Statement*, RFC 5481, IETF, 2009, [4.1. szakasz](https://www.rfc-editor.org/rfc/rfc5481.html#section-4.1).

| Futó ágak | Szomszédos mintapárok | P50 | P95 | Futásonkénti P95 mediánja |
|---:|---:|---:|---:|---:|
| 30 | 2128 | 8,81 ms | 37,34 ms | 36,54 ms |

A 120 induláskori mintán és a 240 azonos modelllépésű újraközlésen kívül nem volt hibás `world` rekord vagy kimaradó belső lépés az elemzett tartományban. Az összevont P50/P95 leíró statisztika; a 2128 mintapár nem tekinthető független kísérleti ismétlésnek. Szünetben nincs azonos folyamatos modelladatfolyam, ezért nem számítunk szünet–futás különbséget. A P95 nem garantált üzemeltetési határérték.

A ZIP kibontott `forras` könyvtárában:
```powershell
.\.venv\Scripts\python.exe -m mini_yard.delay_variation results/mqtt-campaign-2026-11-26-r8 --out mintaingadozas.json
```

A program a kampánytervben felsorolt összes futáspárt megköveteli. A terv, az elemezendő nyers naplók és a futáskonfigurációk SHA-256 lenyomatának egyeznie kell az eredeti kampányjegyzékkel. Hiányzó futás, megváltozott bemenet vagy nem egyező konfiguráció esetén nem ad eredményt. Ez a csomag épségének ellenőrzése, nem digitális aláírás vagy eredethitelesítés. A beadási csomag `bizonyitek/r34` mappájának JSON-ja megadja az ellenőrzött bemenetek számát és a futásonkénti lenyomatokat. A második ellenőrzés a becsült fogadói időköz és a küldői időköz különbségéből, független kvantilisszámítással ugyanazt a két értéket adta.

## Futásdiagnosztika a műszerfalon

A felső **Próbák** link közvetlenül a beavatkozási kapcsolókhoz ugrik. Az **Napló → Futásdiagnosztika → Napló ellenőrzése** gomb a jelenlegi futás rögzített naplórészletét ellenőrzi, és ugyanazt a Petri-ellenőrzőt futtatja, mint a CLI. Az eredmény járművenként mutatja a nyugtázott vagy folyamatban lévő parkolást, külön listázza a jelzéseket és a naplóeltéréseket, és új futáskor törlődik. A panel kérésre frissül. Az aktív futás naplója később bővülhet. 96 MiB felett használd az MQTT JSONL-exportot és a parancssori ellenőrzőt.

A **Pillanatkép mentése** gomb a már megjelenített ellenőrzést menti, nem indít új lekérdezést. A jelentésben benne van a futásazonosító, az ellenőrzés UTC-időpontja, az elemzett naplóprefix mérete (source_bytes) és SHA-256 lenyomata (source_sha256). Ha az MQTT JSONL-export később készült, a jelentés az export első source_bytes bájtjával vethető össze. Az üres, még nem értékelhető futást a felület külön jelzi; sérült vagy félbeszakadt naplórészletre nem ad sikeres eredményt.

### Két futás összehasonlítása

1. Az alapfutás befejezésekor kattints a **Napló ellenőrzése**, majd a **Rögzítés A-ként** gombra.
2. Indíts új futást azonos beállításokkal, és csak a vizsgált beavatkozást változtasd meg. A végén ellenőrizd a friss naplót, majd válaszd a **Rögzítés B-ként** gombot.
3. A két azonosító és a számok a **Futások összehasonlítása** táblában jelennek meg. A rögzített jelentések új futást túlélnek, az oldal újratöltése vagy a **Tábla törlése** elfelejti őket. Egy futás nem lehet mindkét oszlopban.

A panel a nyugtázások mellett a gyalogos-, érzékelő- és kapcsolatkimaradási megállásba történő, egyedi MQTT-eseményként naplózott belépéseket számolja, nem azok időtartamát. A jármű ideje az elfogadott kiküldési és nyugtázási esemény modellidejének különbsége; nyugtázás vagy érvényes időpont nélkül nincs mért idő. B−A időkülönbség csak két teljes, naplóeltérés nélküli futásban, azonos célhelyre befejezett parkolásnál jelenik meg. A modellidő nem azonos a falióra szerinti idővel. A tábla két próba leíró összevetése: eltérő induló feltételek mellett a különbség nem tulajdonítható egyetlen beavatkozásnak.

A lefedettség a beállított autonóm járművek számát használja viszonyítási alapnak. Külön látszik a nyugtázott jármű, a megkezdett, de nem nyugtázott parkolás, valamint az a tervezett autó, amelynek a pillanatképében nincs kiküldési nyoma. Az utóbbi nem automatikusan hiba vagy igazolt várakozás. A részfutás rögzíthető, de nem kap kész futással egyenértékű B−A időértéket. A napló lenyomata továbbra is csak a vizsgált bájtokat azonosítja; a tervezett darabszám az adott futás konfigurációjából származik.

A tábla billentyűzetes törlése után a fókusz a látható rögzítőgombra, új futás vagy még nem rögzíthető napló esetén a Napló ellenőrzése gombra kerül. Kis nézetben a felület szükség esetén odagörget, hogy a rögzített fejléc ne takarja el a fókuszt.

Az **Autók az új futásban** mező 1–10 autonóm autót enged. A választás az **Új futás** gombbal érvényesül: a pillanatnyi futás, a kézi foglalások és a korábbi napló nem változik meg a mező kiválasztásától. Az új futás szüneteltetve indul, a kézi elrendezést törli; a beállítás nem írja át a config.json fájlt. Eltérő autószámú jelentéseknek van külön oszlopa, de az A/B tábla nem mutat időbeli különbséget. Hosszabb vagy nagyobb létszámú futásnál a böngészős naplókorlát elérhető; az MQTT JSONL-export és a parancssori elemzés ekkor is használható.

A beállított autószám meghaladhatja a parkolóhelyek számát. A megtelt parkolóban a többi autó mozdulatlan marad és helyre vár. Ha például egy kézzel betett autót eltávolítasz, a következő várakozó megkaphatja a felszabadult helyet. A változatlanul telt parkoló mellett a futás nem lesz teljes.
