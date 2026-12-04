# Petri-hálós folyamatellenőrzés és válaszidő-diagnosztika

A diagnosztika olvassa a szimulátor exportjait, de nem avatkozik be az MQTT-adatútba vagy a járművezérlésbe. Python 3.12-t és kizárólag szabványos modulokat használ. A parancsokat a projekt gyökeréből futtasd:

```powershell
python -m tools.parking_evidence trace "C:\utvonal\mqtt.jsonl"
python -m tools.parking_evidence trace "C:\utvonal\teljes-mqtt.jsonl" --require-complete --output nyomvonal.json
python -m tools.parking_evidence latency "C:\utvonal\operations.jsonl" --output valaszido.json
python -m unittest tests.test_parking_evidence -v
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

A megfigyelő külön listázza az érzékelő- vagy kapcsolatkimaradás miatti megállást, a késői gyalogosjelet, a parkolási hibát és az ismételt foglalásegyeztetést. Ezek diagnosztikai megfigyelések, nem önmagukban szabályszegések. A megfigyelő az export sorrendjében vizsgálja a rekordokat. Egy megszakított vagy hiányos export nem igazolja a teljes folyamatot. A befejezetlen járművek nem szabályszegések, kivéve ha a futást a parancsban teljesnek jelölöd (`--require-complete`: nem nulla visszatérés befejezetlen vagy üres futásra).

A vizsgálat nem teljes állapottér-bejárás, nem hitelesíti a nyers adat eredetét a fájl SHA-256 lenyomatán túl, és nem verifikál fizikai járműbiztonságot. A diagnosztikát a teljes futás elejétől exportált naplóval használd.

## Válaszidő-ingadozás

A parancs a kampány `observed_consistency_ms` értékeit dolgozza fel, a bemelegítéseket kizárja. A megfigyelt válaszidő a művelet kezdeményezésétől a konzisztens megfigyelői állapot első sikeres lekérdezéséig tart, így nem puszta hálózati késleltetés. Az egyes feltételek P50, P95 és P95–P50 mutatója műveletszintű, leíró statisztika, lineárisan interpolált mintakvantilissel. A páros elemzés továbbra is futásonkénti mediánokon alapul; a műveleteket nem kezeli független kísérleti ismétlésként. Hiányos vagy azonos futásokat újrahasználó páros vizsgálatot nem fogad el.

Tananyag: [Ipar 4.0, diszkrét események/Petri-hálók és ipari hálózatok](https://www.unigaku.com/courses/industry-40/).

## Futásdiagnosztika a műszerfalon

A felső **Próbák** link közvetlenül a beavatkozási kapcsolókhoz ugrik. Az **MQTT és napló → Futásdiagnosztika → Napló ellenőrzése** gomb a jelenlegi futás rögzített naplórészletét ellenőrzi, és ugyanazt a Petri-ellenőrzőt futtatja, mint a CLI. Az eredmény járművenként mutatja a nyugtázott vagy folyamatban lévő parkolást, külön listázza a jelzéseket és a naplóeltéréseket, és új futáskor törlődik. A panel kérésre frissül. Az aktív futás naplója később bővülhet. 96 MiB felett használd az MQTT JSONL-exportot és a parancssori ellenőrzőt.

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
