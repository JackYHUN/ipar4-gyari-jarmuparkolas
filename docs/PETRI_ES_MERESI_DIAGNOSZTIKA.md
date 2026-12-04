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

A felső **Próbák** link közvetlenül a beavatkozási kapcsolókhoz ugrik. Az **MQTT és napló → Futásdiagnosztika → Napló ellenőrzése** gomb a jelenlegi futás rögzített naplórészletét ellenőrzi, és ugyanazt a Petri-ellenőrzőt futtatja, mint a CLI. Az eredmény járművenként mutatja a nyugtázott vagy folyamatban lévő parkolást, külön listázza a jelzéseket és a naplóeltéréseket, és új futáskor törlődik. A panel kérésre frissül. Az aktív futás naplója később bővülhet. 16 MiB felett használd az MQTT JSONL-exportot és a parancssori ellenőrzőt.

A **Pillanatkép mentése** gomb a már megjelenített ellenőrzést menti, nem indít új lekérdezést. A jelentésben benne van a futásazonosító, az ellenőrzés UTC-időpontja, az elemzett naplóprefix mérete (source_bytes) és SHA-256 lenyomata (source_sha256). Ha az MQTT JSONL-export később készült, a jelentés az export első source_bytes bájtjával vethető össze. Az üres, még nem értékelhető futást a felület külön jelzi; sérült vagy félbeszakadt naplórészletre nem ad sikeres eredményt.
