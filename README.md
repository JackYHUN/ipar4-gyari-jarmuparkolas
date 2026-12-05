# Gyári járműparkolás – helyi demonstrátor

A kódtár a járműmodellt, a valódi helyi MQTT-adatutat, a műszerfalat és ezek automatizált ellenőrzését tartalmazza. A kézi parkolófoglalás már ott álló autókkal is vizsgálhatóvá teszi a szabad kapacitást.

Egy szimulált autó a gyártósor kijáratától egy központilag lefoglalt parkolóhelyre jut. Az útját zebra keresztezi: virtuális érzékelés alapján megáll, majd a gyalogos távozása után továbbhalad. A járműmodell, a parkolókezelő és a megjelenítést kiszolgáló megfigyelő valódi, helyi MQTT-közvetítőn keresztül kommunikál.

A demonstrátor a helyfoglalás nyomon követésére, a megállási okok visszakeresésére és a parkolási idő vizsgálatára szolgál. A kód, a dokumentáció és az automatikus vizsgálatok AI-közreműködéssel készültek. A [munkanapló](docs/SAJAT_MUNKA_NAPLO.md) a fejlesztési előzmények mellett kitöltendő saját mérési jegyzőkönyvet is tartalmaz; önálló hallgatói teljesítményt csak ténylegesen elvégzett tevékenység igazolhat.

## Élő Futáselemző (05)

Az éles felület a valódi helyi MQTT-közvetítőn át fogadott állapotot és a HTTP-vezérlést használja. A sötét 05-ös nézetben az udvar mellett látszik a választott jármű és a forgalmi próba. A térképen a szürkéskék vonal a tervezett út, a mentaszínű nyom pedig a felületen megfigyelt pozíciók részleges nyoma, nem visszamenőleg kirajzolt terv. A futás idővonala az utolsó 80 fogadott eseményt mutatja; a teljes napló letölthető. A csarnok belső útján a várakozó autók a kapu felé néznek, és az élő indulási állapot alapján előregurulnak. A sor animációja szemléltetés, nem járműtelemetria. A kijárati átadás diszkrét, a mért út a tényleges kijárati ponttól indul. A zebra az alsó járdát a csarnok külön gyalogosbejáratával köti össze. A térképréteg rajzi eltolása nem mozgatja át a modell útvonalát, zebrát vagy stopvonalát.

A felületváltás nem módosítja a járműmodellt, az MQTT-üzeneteket, a naplóformátumot vagy a mérési módszert. A korábbi mérési kampányok és mintafelvételek a rögzítéskori kiadást dokumentálják. A Noto Sans felületbetű licencét a [betűlicenc](docs/vendor/NotoSans-OFL.txt) tartalmazza.

## Indítás Windows alatt

A mappában indított PowerShellből:

```powershell
powershell -ExecutionPolicy Bypass -File .\inditas.ps1 -Paused
```

Az alkalmazás HTTP-portja **8766**, MQTT-portja **19085**. Önálló telepítéshez a saját `.venv` környezet létrehozása szükséges.

Új gépen, Python 3.12 telepítése után:

```powershell
py -3.12 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements-lock.txt
powershell -ExecutionPolicy Bypass -File .\inditas.ps1 -Paused
```

A [műszerfal](http://127.0.0.1:8766/) a szimulációt és az MQTT-n fogadott naplót mutatja. A szüneteltetett futás az **Indítás** gombbal folytatható. Az **Új futás** külön naplókönyvtárat hoz létre, és szüneteltetett kezdőállapotot ad.

## Már parkoló autók kézi elhelyezése

A térkép mellett található kezelővel egy szabad parkolóhelyre már leparkolt autó helyezhető. A rendszer közvetlenül a parkolóhelyre teszi; nem modellez hozzá behajtást vagy megtett utat. Ez a parkoló kezdeti, illetve kézzel megadott foglaltságának vizsgálatára szolgál.

A parkolókoordinátor az MQTT-n érkező elhelyezési kérésről a hely aktuális állapota alapján dönt. Foglalt vagy lefoglalt helyet nem ír felül. Az elfogadott autó a fogadott világállapotban és a térképen is megjelenik; a kezelő megvárja a visszaigazolást. Az elhelyezések az MQTT-naplóban visszakereshetők.

Ezek a helyben álló autók a `world.parked_cars` listában találhatók. A gyártósorról érkező autók továbbra is a `world.cars` listát alkotják: a teljesítési számláló az adott futás beállított számú érkező autóját méri (alapból hármat), a szabad helyek száma viszont mindkét csoport foglalását figyelembe veszi. Új futásban a kézzel elhelyezett autók is törlődnek. Ha minden hely elfogy, az érkező autó kiosztásra vár.

A **„Kézzel elhelyezett autó”** választóból egy ilyen háttérjármű külön is eltávolítható az **„Autó eltávolítása”** gombbal. A hely felszabadításáról is az MQTT-koordinátor dönt; a rajz csak visszaigazolt változás után módosul. Futó modellben a kapacitásra váró autó a következő helyigénylésével megkaphatja a felszabadult helyet, új futás nélkül. A gyártósorról érkező flotta lefoglalt helye és már leparkolt autója ezzel nem távolítható el.

Minden kézi elhelyezés saját `placement_id` azonosítót kap. Ez megkülönbözteti az ugyanarra a helyre később betett autót a korábbitól: régi eltávolítási kérés vagy megismételt korábbi visszaigazolás nem változtathatja meg az új foglaltságot. A működés és az ellenőrzési esetek a [kapacitásfelszabadítás leírásában](docs/KAPACITAS_FELSZABADITAS.md) szerepelnek.

## A feladat határa

Az alapbeállítás három autó, nyolc parkolóhely, egy zebra és egy rögzített úthálózat. Egyszerre legfeljebb egy autó mozog; a többjárműves kereszteződési konfliktusok kezelése nem része ennek a változatnak. A várakozási területről a kijárathoz kerülés diszkrét átadás, nem modellezett sorban haladás; a megtett utat a kijárattól számolja a program. A gyártósori flotta leparkolt autója nem távozik, a parkolóhelye foglalt marad. A kézi háttérjármű eltávolítása pillanatszerű foglaltságmódosítás, nem modellezett kihajtás. Kevés parkolóhelynél továbbra is maradhat várakozó autó.

A térkép helyi, 64 × 38 méteres koordinátarendszert használ. A jármű a megközelítési út végén megáll, majd 3 m sugarú íven és egyenes szakaszon, legfeljebb 1,2 m/s sebességgel parkol be. A pozíció, az irány, a kontúr és a sebesség fél modellmásodpercig legyen megfelelő. Kommunikációs és érzékelőhiba esetén a szimulált védelmi megállás azonnali.

## Működés és adatút

1. A jármű parkolóhelyet kér az MQTT-közvetítőn keresztül.
2. A koordinátor az első szabad helyet lefoglalja, és a kéréshez tartozó választ küld.
3. A jármű a kapott útvonalon halad, közben állapotot és virtuális szenzoradatot publikál.
4. A megfigyelő MQTT-üzenetekből építi fel a műszerfal állapotát, és naplózza a fogadott üzeneteket.
5. Az érvényes véghelyzetről a jármű végjelentést küld. A koordinátor ellenőrzi a foglalást és a pózt, majd nyugtázza a befejezést. Elveszett jelentés vagy nyugta esetén az eredeti foglalás azonosítójával történik az ismétlés.

A fő állapotok a helyigénylés, a megközelítés, az íves igazodás, a lassú beállás, a véghelyzetmérés, a nyugtára várás és a nyugtázott parkolás. Tizenkét gyors jelentés után öt modellmásodpercenként folytatódik az egyeztetés ugyanazzal a foglalással. A már igazolt véghelyzet nyugtája szüneteltetett futásban is azonnal lezárja a műveletet. A [UML-architektúra](docs/architecture.puml) és az [állapotgép](docs/state-machine.puml) szerkeszthető szöveges forrás.

## Mértékegységek és idő

| Jel | Jelentés | Egység / ütem |
| --- | --- | --- |
| `x`, `y`, `distance_m` | Hely és megtett út | m |
| `speed` | Járműsebesség | m/s |
| `heading` | Irány; kelet 0°, észak −90° | fok |
| `sim_time` | Eltelt modellidő | s |
| `stop_time_s` | Okonként összegzett álló modelllépések ideje | szimulációs s |
| Telemetria | Jármű- és szenzorminta | 1 / dt Hz modellidőben, alapértéken 10 Hz |
| Szívverés | Koordinátori kapcsolat felügyeleti jele | 5 Hz valós időben |

Az 1×, 2× és 4× futási sebesség a modellidő ütemét változtatja. A kommunikációfelügyelet monoton valós órát használ; a két időalapot a kiértékelésben külön kell kezelni. A `received_utc` a fogadás falióra szerinti időbélyege. A szimulált méréshez nem tartozik kalibrált fizikai mérési bizonytalanság; a 0,1 másodperces modelllépés és az ideális geometria lényeges korlátozás.

A támogatott lépésköz 0,025–0,1 s, az életjel határideje 0,6–60 s. A konfigurált érzékelőtávnak fedeznie kell a stopvonal távolságát, a lépésnyi reakcióutat és a fékutat. Az ismeretlen mezők és a megengedett tartományon kívüli értékek indítási hibát okoznak. A zebra figyelése a jármű hátsó élének áthaladásáig tart. A túl későn érkező jel külön esemény. Az állapotválasz `clock` mezője tartalmazza a kihagyott modellidőt és a modellidő/valós idő arányát. A futás órakivonata új futás indításakor és szabályos leállításkor `clock.json` néven mentődik.

## Hibahelyzetek és napló

A kezelőfelületről gyalogos jelenléte, virtuális érzékelőhiba és kommunikációs hibamód kapcsolható. A kommunikációs hibamód szünetelteti a szívverés publikálását, a járműoldalon pedig figyelmen kívül hagyja a normál kiosztási parancsokat; a telemetria a megfigyeléshez továbbra is elérhető. A már parkoló autók kézi elhelyezése külön kezelői menedzsmentút, amely ebben a hibamódban is működik. Ez irányított hibainjektálás, nem teljes broker- vagy hálózatleállítás.

A megfigyelő által elfogadott MQTT-üzenetek és a helyi kezelői rekordok JSONL-fájlba kerülnek; a felületen csak a legutóbbi üzenetek és események látszanak. Az aktuális napló elérési útját a `/api/state` válasz `log_file` mezője jelzi. Exportok:

- `/api/export?kind=messages`: fogadott MQTT-üzenetek;
- `/api/export?kind=telemetry`: járműminták CSV-ben;
- `/api/export?kind=events`: események.

Az export a naplót darabonként olvassa. A CSV képletszerű szövegmezőit szövegként jelöli, a nyers érték a JSONL-ben kereshető vissza. Befejezett flottánál ritkított világállapot és életjel marad a rendszerben. A HTTP-kiszolgáló csak a tényleges helyi portra címzett loopback kéréseket fogadja el. Elavult MQTT-adatnál a vezérlés 503-as választ kap, a felület az utolsó ismert állapotot jelzi. A helyi broker előfizetése névtelen. A futtató a szerepkörhöz és a témához kötött üzeneteket futásonkénti HMAC-kulccsal hitelesíti, és a minták korát a hitelesített küldési idő alapján vizsgálja.

A gyalogos- és érzékelőkapcsoló eseménye modelllépés nélkül is kimegy. MQTT-kieséskor az esemény sorban marad, és a megfigyelő általi naplózásig újrapróbálkozik. Ha szabályos leállításkor vagy futásváltáskor az esemény még nem érkezett meg, az előző futás naplója helyi `operator/control_event` rekordot őriz. A helyi HTTP-kiszolgáló legfeljebb 16 aktív kapcsolatot dolgoz fel. A kérésvonal és a fejléc teljes beolvasására öt másodperc jut, a vezérlőkérés törzsére további három.

Nagy JSONL-naplóhoz futtatható a `python tools/log_segments.py results/<futás>/mqtt.jsonl --output results/szakaszok --max-mib 16` parancs. A lezárt sorokat eredeti sorrendben, teljes rekordokkal menti, majd visszaolvasással ellenőrzi a teljes adatsor lenyomatát.

A kézi eltávolítás `parked_removed` eseményt ad a hely, a kérés és az elhelyezés azonosítójával. A kezelőfelület az egyező nyugta és a két egyező állapotminta után tekinti késznek a műveletet. Amíg a modell nem dolgozta fel a nyugtát, a HTTP API 409-es választ ad az azonos helyet érintő új kérésekre, időtúllépés után is. Az eredeti kérés ugyanazzal az azonosítóval ismételhető, a többi hely kezelhető. A kezelőparancsok az aktuális futáshoz kötöttek.

A járművek `stop_time_s` mezője külön gyűjti a gyalogos (`pedestrian`), az érzékelőhiba (`sensor_failure`) és a felügyelt szívverés hiánya (`communication`) miatti álló modellidőt. A CSV-ben ezek a `stop_pedestrian_s`, `stop_sensor_failure_s` és `stop_communication_s` oszlopok. A számlálók az adott autó adott futásában összegzettek, ezért a CSV soraiban szereplő értékeket nem szabad összeadni: autó és futás szerint az utolsó mintát vagy két minta különbségét kell használni. Régi, mező nélküli napló exportálásakor az új oszlopok üresek.

Csak az aktív autó teljesen álló modelllépése számít bele; a fékezés, a sorban állás, a helyigénylés és a parkolás utáni idő nem. A zebra miatti megállást elérő, még elmozduló lépés kimarad, így megállásonként legfeljebb egy lépésnyi részidő hiányozhat. Szüneteltetéskor nem fut modelllépés, új futásban a számlálók nulláról indulnak. Egyidejű okoknál a meglévő megállási prioritás érvényes: szívveréshiány, érzékelőhiba, gyalogos; egy lépés nem számolódik kétszer. Ezek modellmásodpercek, nem a számítógép előtt eltelt valós idő.

## Ellenőrzés és bemutatás

Saját virtuális környezettel:

```powershell
.\.venv\Scripts\python.exe -m unittest discover -s tests -v
.\.venv\Scripts\python.exe -m tests.integration
.\.venv\Scripts\python.exe -m tests.verify_frontend
```

A második parancs valódi MQTT/HTTP integrációt ellenőriz. A harmadikhoz külön Node.js szükséges a PATH-on; a felületi JavaScriptet minimális DOM-mal ellenőrzi, nem valódi böngészővel. A modellteszt és a működő hálózati adatút bizonyítása külön feladat. A részletes ellenőrzési esetek az [ellenőrzési tervben](docs/ELLENORZESI_TERV.md), a magyarázat és a háromperces bemutató a [védési útmutatóban](docs/VEDESI_UTMUTATO.md) található. A tényleges teszteredményt az adott futás kimenete, illetve – ha létrejött – a `results/verification.json` (ismételt futásnál az időbélyeges `results/verification-*.json`) rögzíti; ez a leírás önmagában nem sikerigazolás.

A felületi ellenőrzés a létrehozott nyugta pontos útvonalát kiírja. Ha a `results/ui/design-v2/frontend-check.json` már létezik, új, sorszámozott fájlba ment, és megőrzi a korábbi nyugtát.

A valódi böngészős próba rögzített Playwright-verzióval futtatható: Node.js 22 vagy 24, majd a projekt gyökerében npm ci és npx playwright install chromium. A `node tests/browser.cjs` valódi böngészős próbát indít. A `MINI_YARD_PYTHON` változóban megadható a virtuális környezet Pythonja. A teszt ideiglenes mappában fut saját HTTP- és MQTT-porttal.

A [mérési módszer](docs/MERESI_MODSZER.md) a kézi foglaltságkezelés MQTT-válaszidejét hasonlítja össze szüneteltetett és 4× sebességű futás mellett. A javított mérőprogram 30 alkalmazáspárjának, 120 elemzett műveletének (60 szünetelő, 60 futó; a további 120 bemelegítő művelet nem szerepel az összesítésben) eredménye a `results/mqtt-campaign-2026-11-26-r8/summary.json` fájlban van. A régebbi 720 művelet külön, történeti kampány. A hat páros, 24 mért műveletből álló ismétlő vizsgálatot a [kiegészítő mérési melléklet](docs/KIEGESZITO_MERES.md) ismerteti. Az új feltételek rövidebb blokkokat és 20 ms-os kért lekérdezési szünetet tartalmaznak. A külön parkolási kampány azonos célhelyen hasonlítja össze a zavarmentes és gyalogosjel melletti modellidőt. Az átmeneti szenzorhibát és a telt parkolót külön esetként vizsgálja.

Reprodukálás és a meglévő bizonyíték újraellenőrzése:

```powershell
.\.venv\Scripts\python.exe -B -X utf8 -m experiments.latency_campaign
.\.venv\Scripts\python.exe -B -X utf8 -m experiments.verify_campaign results/mqtt-campaign-2026-11-26-r8 --historical
.\.venv\Scripts\python.exe -B -X utf8 -m experiments.parking_campaign --output results/parkolas-sajat
```

Az új kampány saját könyvtárat és bizonylatot hoz létre. Korábbi forrásverzióhoz tartozó MQTT-kampánynál a `--historical` kapcsoló engedi a mért adatok újraellenőrzését, és jelzi a forráseltérést. Friss Git-klónból a már rögzített kampányok ellenőrzéséhez előbb a beadási ZIP forras/results könyvtárából kell átmásolni a teljes kampánymappát. Enélkül új kampány futtatható, a régi mérés nem ellenőrizhető. A [videó útmutatója](tools/VIDEO_UTMUTATO.md) a valódi MQTT-állapotokból készülő grafikus bemutató újragenerálását is leírja.

A kézi parkolófoglalás használata és a 2026. október 22-i ellenőrzés bizonyítékai a [fejlesztési jegyzetben](docs/KEZI_PARKOLOFOGLALAS.md) találhatók.

A `results/` könyvtár futásnaplói, tesztbizonylatai és képernyőképei helyben keletkeznek, nem részei a követett forráscsomagnak. A dokumentáció ezek relatív kimeneti helyeit és korábbi ellenőrzések azonosítóit is tartalmazza; saját futtatáskor új bizonylat készül.

## Ellenőrzési előzmények

A [GitHub Actions aktuális futásai](https://github.com/JackYHUN/ipar4-gyari-jarmuparkolas/actions/workflows/verify.yml) az adott commit ellenőrzési állapotát mutatják. A 2026. november 27-i [6fd6590 ellenőrzés](https://github.com/JackYHUN/ipar4-gyari-jarmuparkolas/actions/runs/45912264860) sikeresen befejeződött. Ugyanezen a forráson az ismételt helyi ellenőrzésben 48 Python-teszt és 32 frontend-ellenőrzés sikerült. Az alábbi korábbi futás a mérési verifikátor változtatásának történeti bizonyítéka.

A [dc92781 forrásverzió](https://github.com/JackYHUN/ipar4-gyari-jarmuparkolas/commit/dc92781dd85050128fa122c267ab2c4c29c6fcf6) helyi ellenőrzésében 48 Python-teszt sikerült. A hozzá tartozó [GitHub Actions futás](https://github.com/JackYHUN/ipar4-gyari-jarmuparkolas/actions/runs/45906671291) sikeres. A mérési verifikátor a teljes forráslenyomat-jegyzéket, a nyers kérés/nyugta rekordokat és a két megfigyelt végponti állapotot is ellenőrzi. Az eredeti három kampány 1128 művelete (a bemelegítéssel együtt) megfelelt. A hiányos forrásjegyzéket és a hiányzó koordinátormintákat újraszámolt fájllenyomatok mellett is elutasította. Ez nem kriptográfiai eredetigazolás; a forrás, a napló és az újraszámított eredmények egyezését ellenőrzi.

A mérési adatok és a kézirat a helyi beadási csomagban találhatók; a nyilvános repository a programot és a műszaki dokumentációt tartalmazza. A jelen kiadás dokumentációs pontosítása nem módosítja a futtatható demonstrátort vagy a mérőprogramot.


## Offline műszaki diagnosztika

A [Petri-hálós folyamatellenőrzés és válaszidő-diagnosztika](docs/PETRI_ES_MERESI_DIAGNOSZTIKA.md) a meglévő MQTT- és kampányexportokat vizsgálja. A demonstrátor élő működését nem változtatja meg.

### Autószám módosítása a felületen

Az **Autók az új futásban** mezőben 1–10 autó választható. Az **Új futás** gomb alkalmazza a választást; a jelenlegi futás közben nem változik. A választás a helyi alkalmazás leállításáig számít, a config.json változatlan.

A beállított autószám meghaladhatja a parkolóhelyek számát. A megtelt parkolóban a többi autó mozdulatlan marad és helyre vár. Ha például egy kézzel betett autót eltávolítasz, a következő várakozó megkaphatja a felszabadult helyet. A változatlanul telt parkoló mellett a futás nem lesz teljes.

A helyi MQTT-állapotfolyam egymást követő mintáinak változását külön [ingadozásvizsgálat](docs/PETRI_ES_MERESI_DIAGNOSZTIKA.md#egymást-követő-mqtt-minták-késleltetésének-változása) számítja a beadási csomag r8 nyers adataiból. A mérés nem változtat a vezérlésen.
