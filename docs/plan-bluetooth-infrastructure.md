# Plan: zentrale Bluetooth-Infrastruktur in `ioBroker.ble`

Status: Phase 0 bis 4 umgesetzt, mehrere Remote-Scanner umgesetzt, alles nur gegen Fakes getestet · Stand 2026-11-25

## Wie dieses Dokument zu lesen ist

Dieses Dokument beschreibt **Architektur und Entscheidungen**. Es ist keine Arbeitsanweisung. Wer eine Phase umsetzt, arbeitet nach der Spezifikation dieser Phase. Wo Plan und Spezifikation sich widersprechen, gilt die Spezifikation.

| Dokument | Zweck |
|---|---|
| `AGENTS.md` (im Repo-Stamm) | Aufbau des Codes, wie er jetzt ist, Regeln, Befehle, Stolperfallen |
| `docs/plan-bluetooth-infrastructure.md` (dieses) | Warum es so gebaut wird: Zielbild, Entscheidungen E1–E8, Phasen, Risiken |
| `docs/spec-phase-2-gatt.md` | Verbindliche Umsetzung von Phase 2, für beide Repos |
| `docs/pvvx-protocol.md` | Protokoll der pvvx-Firmware für Zeit, Version und Firmware-Update, mit Testvektoren. Grundlage für Phase 3 und 4 |
| `docs/spec-phase-3-pvvx-time.md` | Verbindliche Umsetzung von Phase 3 |
| `docs/spec-phase-4-pvvx-ota.md` | Verbindliche Umsetzung von Phase 4, für beide Repos |
| `docs/plan-ble-gateway.md` | Zielbild: Empfang und Empfänger wandern nach `ioBroker.ble-gateway`, `ble` behält Decoder und Objekte. Aufgabenteilung, Scan-Response, Duplikate, offene Punkte |

| Phase | Stand | Spezifikation |
|---|---|---|
| 0, 1a | umgesetzt (dieses Repo) | – |
| 1b | umgesetzt (`DrozmotiX/ioBroker.esphome`, Branch `ccr-ble-gateway-forwarding`) | – |
| 2 | umgesetzt (dieses Repo, Teil A/B; `DrozmotiX/ioBroker.esphome`, Branch `ccr-ble-gateway-gatt` auf `main`, Teil C). Nicht an Hardware geprüft: Verbindungen über einen echten ESP32, CCCD-Schreiben nach Notify | `docs/spec-phase-2-gatt.md` |
| 3 | umgesetzt (dieses Repo, `src/plugins/atc/pvvx/`). Nicht an Hardware geprüft: ganzer Ablauf mit echtem Thermometer über echten Proxy, Schreibart `withResponse: false` | `docs/spec-phase-3-pvvx-time.md` |
| 4 | umgesetzt (dieses Repo, `src/plugins/atc/pvvx/`; `ioBroker.esphome`, Branch `ccr-ble-gateway-gatt`: `gatt:writeSequence`). Vor dem Hardware-Test umgesetzt: H1 bis H5 haben die Annahmen aus der Spezifikation, Abschnitt 0. Nicht an Hardware geprüft | `docs/spec-phase-4-pvvx-ota.md` |
| 5, 6 | offen | fehlt |

Eine Phase ohne Spezifikation wird nicht umgesetzt.

Ziel: `ioBroker.ble` wird die zentrale BLE-Schicht für ioBroker. Er stellt mehrere Empfänger (ESPHome-Bluetooth-Proxies, lokaler Dongle) bereit, macht aktive GATT-Verbindungen möglich und bietet anderen Adaptern eine API. Der konkrete Anlass sind pvvx-Thermometer ([ATC_MiThermometer](https://github.com/pvvx/ATC_MiThermometer)), deren Uhrzeit automatisch synchronisiert werden soll (inklusive Sommer-/Winterzeit) und auf die Firmware-Updates ausgerollt werden sollen.

Grundsätze aus der Vorab-Diskussion:

- **Ein Adapter.** Wir trennen logisch im Code, nicht physisch in mehrere Adapter.
- **Transport und Protokoll bleiben getrennt.** Die Transportschicht weiß nicht, was ein pvvx-Thermometer ist.
- **Ausschließlich für ioBroker.** Es gibt keinen externen Daemon und kein eigenes Netzwerkprotokoll.
- **Kein eigenes ESP32-Protokoll.** Wir verwenden die ESPHome Native API.
- **`ble` kennt keine anderen Adapter.** Er stellt eine generische Gateway-Schnittstelle bereit. Adapter, die BLE-Pakete empfangen, liefern sie dort von sich aus ab. Der erste ist [`ioBroker.esphome`](https://github.com/DrozmotiX/ioBroker.esphome): Er hält weiterhin die Verbindung zum ESP (Key, Discovery, Reconnect) und schickt die Bluetooth-Pakete an `ble`.

---

## 1. Ausgangslage vor Phase 0

Dieser Abschnitt beschreibt den Code, wie er **vor** dem Umbau war. Er erklärt, warum die Phasen so geschnitten sind. Den heutigen Aufbau beschreibt `AGENTS.md`.

| Datei | Aufgabe heute | Bewertung für den Umbau |
|---|---|---|
| `src/scanProcess.ts` | Startet `noble` in einem Kindprozess und schickt `discover` per IPC. Alternativ läuft er als eigenständiger TCP-Server (`blerp`, Option `server`). | Das ist schon eine einfache Transport-Abstraktion, aber nur für Scanning und nur für eine Quelle. |
| `src/lib/scanProcessInterface.ts` | Definiert das Nachrichtenformat (`ScanMessage`, `InboundMessage`) und `PeripheralInfo` als Pick aus dem noble-Typ `Peripheral`. | `PeripheralInfo` ist an noble gekoppelt. Das wird das neutrale Advertisement-Modell. |
| `src/main.ts` (544 Zeilen) | Enthält alles: Konfiguration, Prozessstart, TCP-Client, `onDiscover`, Plugin-Auswahl, Objekt- und State-Anlage, RSSI-Drosselung, `allowNewDevices` und `message` (nur `getHCIPorts`). | Muss in Module zerlegt werden. Das ist der größte Refactoring-Block. |
| `src/plugins/*` | Decoder mit dem Interface `isHandling`, `createContext`, `defineObjects` und `getValues`. Sie arbeiten rein auf `PeripheralInfo`. | Bleiben unverändert, solange `PeripheralInfo` gleich aussieht. |
| `admin/src/index.tsx` | React-Konfigurations-UI (iobroker-react). | Braucht eine Liste der Gateways (Proxies). |

Wichtige Beobachtungen:

- Die Geräte-ID ist `peripheral.address`, also die MAC-Adresse in Kleinbuchstaben mit Doppelpunkten. Neue Transporte **müssen genau dieses Format liefern**, damit bestehende Objekte erhalten bleiben.
- Wenn mehrere Empfänger dasselbe Advertisement sehen, wird es heute mehrfach dekodiert. Bei einer einzelnen Quelle fällt das nicht auf, bei Proxies schon.
- `noble` läuft bewusst in einem eigenen Prozess, weil es dort Probleme beim Wechsel zwischen Scanning und Verbindungen gab und native Abstürze den Adapter nicht mitreißen sollen.

---

## 2. Zielarchitektur

```
                       ┌───────────────────────── ioBroker.ble ─────────────────────────┐
 Andere Adapter ──sendTo──► api/            (RPC + Push-Abos, Leases)                   │
                       │     │                                                          │
                       │  drivers/          aktive Geräteprotokolle (pvvx: Zeit, OTA)   │
                       │  plugins/          passive Decoder (bestehend, unverändert)    │
                       │     │                                                          │
                       │  devices/          Registry: Gerät ↔ Gateways, RSSI, lastSeen  │
                       │  connections/      GATT-Sessions, Queue, Locks, Slots, Timeouts│
                       │  scanner/          Advertisement-Fan-out, Dedupe, Drosselung   │
                       │     │                                                          │
                       │  transports/       Transport-Interface                         │
                       │   ├─ remote-gateway/ von anderen Adaptern gelieferte Gateways  │
                       │   ├─ noble-local/  bestehender Kindprozess (Scan)              │
                       │   └─ noble-remote/ TCP-Clients für Remote-Scanner (blerp.js)   │
                       └──────────────▲─────────────────────────────────────────────────┘
                                      │ sendTo an ble.0: Pakete abliefern (§4a)
                                      │ (Rückweg nur für GATT-Befehle)
                       ┌──────────────┴──────── ioBroker.esphome ───────────────────────┐
                       │  ble-forwarder/     Pakete bündeln und an ble.0 schicken       │
                       │  bestehend:         Geräteverwaltung, Keys, Reconnect          │
                       │                     @2colors/esphome-native-api                │
                       └──────────────┬─────────────────────────────────────────────────┘
                                      │ ESPHome Native API (eine Verbindung pro ESP)
                               ESP32 Bluetooth-Proxies
```

### 2.1 Kernentscheidungen

**E1: Transport-Interface statt eines festen Scanners.**
Jede Quelle implementiert dasselbe Interface (siehe Abschnitt 3). Die bisherigen Varianten „lokaler Kindprozess“ und „TCP-Server“ werden die ersten beiden Implementierungen, ohne Funktionsänderung. Als dritte kommt `remote-gateway` hinzu: Gateways, die andere Adapter über die Gateway-Schnittstelle (§4a) liefern. Jeder ESP erscheint dabei als **eigenes Gateway** (`esphome.0:proxy-og`), damit Registry und Connection Manager einzelne Proxies unterscheiden können. Mehrere Transporte können gleichzeitig aktiv sein, zum Beispiel ein lokaler Dongle und drei Proxies.

**E2: Ein neutrales Advertisement-Modell, die Decoder bleiben unverändert.**
`PeripheralInfo` wird ein eigener Typ, nicht mehr ein `Pick<noble.Peripheral>`. Er hat dieselben Felder (`address`, `addressType`, `rssi`, `advertisement.{localName, serviceData[], manufacturerData, serviceUuids}`) plus `gatewayId`. Der `esphome`-Adapter leitet die **rohen AD-Bytes** weiter, ohne sie zu interpretieren. Das Parsen übernimmt `ble` mit einem **AD-Struktur-Parser** (`lib/ad-parser.ts`), der dieselbe Form erzeugt wie noble. Damit funktionieren Xiaomi, BTHome, Ruuvi und `_default` ohne Änderung, und das Bluetooth-Wissen bleibt in `ble`.

**E3: Device Registry mit Mehrfach-Empfang.**
Pro MAC-Adresse speichert die Registry `{ gateways: Map<gatewayId, { rssi, lastSeen }> }`. Daraus ergeben sich:
- **Bester Gateway** für Verbindungen: der stärkste RSSI der letzten N Sekunden, mit Hysterese, damit nicht ständig gewechselt wird.
- **Dedupe für Decoder:** Ein identischer Payload innerhalb eines kurzen Fensters (zum Beispiel 1 s) wird nur einmal dekodiert. Der `rssi`-State zeigt den besten Wert.
- Optional ein State `<device>.gateway`, der zeigt, welcher Proxy das Gerät am besten empfängt. Das ist nützlich für Anwesenheit und Fehlersuche.

**E4: Connection Manager als einzige Stelle für aktive Verbindungen.**
- Pro Gerät gibt es höchstens **eine Session** (exklusive Lease). Weitere Anfragen landen in einer FIFO-Queue mit Priorität. Ein OTA-Update hat Vorrang und blockiert den Zeitsync, nicht umgekehrt.
- Pro Gateway werden **Slots gezählt**. ESPHome meldet die freien Verbindungsslots, typischerweise 3.
- Timeouts gibt es für Verbindungsaufbau, einzelne Operationen und Leerlauf. Ein Fehler auf Gateway A führt zu einem erneuten Versuch auf dem nächstbesten Gateway.
- Ein Session-Objekt kapselt `discoverServices`, `read`, `write(withResponse)`, `subscribe(notify)` und `close`. Wer es nutzt, sieht nie, welcher Transport dahintersteht.

**E5: Gerätelogik läuft im Adapter (`drivers/`). Die externe API ist zusätzlich da, nicht der Hauptweg.**

> Stand 2026-11-27: Es gibt kein eigenes `drivers/` mehr. Die Gerätelogik ist der optionale aktive Teil eines Plugins (`Plugin.start`, `src/plugins/plugin.ts`), ein Plugin pro Hersteller oder Gerätefamilie. Der Kern (`main.ts`, `message-handler.ts`, `src/lib/plugin-host.ts`) kennt keinen Hersteller. Der aktive Teil läuft nur, wenn das Plugin unter „Active plugins“ ausgewählt ist, wie der Decoder.
Ein pvvx-OTA-Update dauert laut pvvx etwa 4 Minuten und besteht aus Tausenden kleinen Writes. Die Gerätelogik kommt deshalb als **Driver** in `ble`, analog zu den Decoder-Plugins, und nicht in Fremdadapter, die jeden Schritt per `sendTo` anstoßen. Weil der Weg zum ESP aber selbst über `sendTo` zum `esphome`-Adapter führt, braucht die Gateway-Schnittstelle eine **Sammel-Schreiboperation** (`gatt:writeSequence`, siehe §4a). Damit läuft nicht jeder 20-Byte-Write einzeln durch die States-DB. Die `sendTo`-API (Abschnitt 4) bleibt für Fremdadapter mit einfachen GATT-Operationen gedacht.

**E6: ESPHome-Proxies sind das erste neue Backend. Lokale GATT-Verbindungen kommen später.**
Ein zentraler Dongle reicht nicht, also bringen die Proxies den Hauptnutzen. Lokales GATT (BlueZ über D-Bus oder noble im Kindprozess) ist eine eigene Phase. noble greift über den rohen HCI-Socket an `bluetoothd` vorbei zu. Für Connect neben dem Scannen ist BlueZ über D-Bus meist robuster. Das entscheiden wir erst in Phase 6.

**E7: Gateways liefern ihre Pakete bei `ble` ab. `ble` meldet sich nirgends an.**
Die Abhängigkeit zeigt nur in eine Richtung: Der `esphome`-Adapter kennt `ble`, aber `ble` kennt `esphome` nicht. `ble` stellt eine generische Gateway-Schnittstelle bereit (§4a). Jeder Adapter, der BLE-Pakete empfängt, schickt sie per `sendTo` dorthin.
- **Kein Spezialcode in `ble`.** Es gibt keine Suche nach `esphome`-Instanzen, kein Abo und keine Lease-Verwaltung. `ble` behandelt jeden Absender gleich.
- **Offen für andere Quellen.** Ein Shelly mit Bluetooth-Gateway, ein anderer Adapter oder ein Skript können dieselbe Schnittstelle verwenden. Für reinen Empfang reicht ein einziger Befehl.
- **Eine API-Verbindung pro ESP.** Der Bluetooth-Proxy in ESPHome bedient Advertisements und GATT voraussichtlich nur für *einen* API-Client. Diese Verbindung hält weiterhin der `esphome`-Adapter, samt Host, Verschlüsselungs-Key, Discovery und Reconnect.
- **Der Client existiert schon.** `ioBroker.esphome` nutzt bereits `@2colors/esphome-native-api` (^1.3.6). Die Bibliothek bietet `subscribeBluetoothAdvertisementService`, `connectBluetoothDeviceService(address, addressType, useCache)`, `listBluetoothGATTServicesService`, `read…`, `write…(…, response)`, `notify…`, Descriptor-Zugriffe und `encryptionKey`. `ble` braucht dafür keine neue Abhängigkeit.
- **Der Rückweg bleibt generisch.** Für aktive Verbindungen schickt `ble` GATT-Befehle an den Adapter, der das Gateway gemeldet hat. Den Instanznamen kennt `ble` aus der Meldung selbst.
- **Aufteilung der Zuständigkeiten:** Der liefernde Adapter reicht nur durch und weiß nichts über Decoder, Gateway-Auswahl oder Queues. Diese Logik liegt komplett in `ble`.

Ergebnis der Prüfung von `@2colors/esphome-native-api` 1.3.6 (Phase 1b):
1. **Raw-Advertisements gibt es, gebündelt.** Die Bibliothek abonniert sie automatisch, wenn die Firmware sie kann (API ≥ 1.9, ESPHome ≥ 2023.6.0). In ihren eigenen Events (`ble`, `message.BluetoothLERawAdvertisementsResponse`) ist die Payload aber schon geparst und entfernt. `esphome` liest die Nachricht deshalb direkt vom `frameHelper` der Verbindung, dort kommt sie unverändert an.
2. **Notify-Daten** kommen als `message.BluetoothGATTNotifyDataResponse` auf der Verbindung an. Eine eigene Methode dafür gibt es nicht, sie ist für Phase 2 auch nicht nötig.
3. **Freie Verbindungsslots:** Die Nachrichtentypen sind bekannt (`SubscribeBluetoothConnectionsFreeRequest`, `BluetoothConnectionsFreeResponse` mit `free` und `limit`), eine Methode zum Abonnieren fehlt. Für Phase 2 muss `esphome` die Anfrage selbst über `connection.sendMessage()` schicken oder die Bibliothek bekommt einen PR.
4. **MTU und Fehler** stehen in `BluetoothDeviceConnectionResponse` (`connected`, `mtu`, `error`), das `connectBluetoothDeviceService()` zurückgibt.

**E8: `ble` läuft auch als reiner Hub, ohne Bluetooth-Stick.**
Der Hauptprozess lädt schon heute keinen nativen Code. `noble` wird nur im Kindprozess `scanProcess` geladen. Die Kopplung an lokale Hardware besteht aus vier Stellen:

| Stelle heute | Änderung |
|---|---|
| `main.ts` startet den Scan-Prozess immer (oder verbindet sich mit `server`). | Neue Option `localScanner`, Standard an. Ist sie aus, startet kein Kindprozess, und `noble` wird nie geladen. |
| `handleScanProcessError` beendet den ganzen Adapter, wenn keine Hardware gefunden wird oder `EAFNOSUPPORT` auftritt (Docker ohne Host-Networking). | Ein Fehler des lokalen Scanners beendet den Adapter nicht mehr. Er wird geloggt, und das lokale Gateway gilt als offline. Die Ausnahme bleibt der nötige Rebuild (Exit-Code 13). |
| `@stoprocent/noble` ist eine harte Abhängigkeit mit Install-Skript. Schlägt dessen Build fehl, schlägt die Installation des Adapters fehl. | `noble` wird zur `optionalDependency`. Fehlt es, obwohl `localScanner` an ist, meldet der Adapter das als Fehler und läuft als Hub weiter. |
| `osDependencies` in `io-package.json` installiert auf Linux immer `bluetooth`, `bluez`, `libbluetooth-dev`, `libudev-dev` und `libcap2-bin`. | Bleibt. Die Liste ist statisch und lässt sich nicht von der Konfiguration abhängig machen. Im Hub-Betrieb werden die Pakete nicht gebraucht. |

Das `setcap` auf `node` aus dem README ist nur für den lokalen Scanner nötig. Das README bekommt einen eigenen Abschnitt für den Hub-Betrieb.

Zu prüfen ist, was passiert, wenn die Installation der `osDependencies` fehlschlägt, zum Beispiel in einem Container ohne Paketquellen.

**E9: Linux-Rechner als Empfänger: `blerp.js` nur für den Empfang, als vollwertiges Gateway über ioBroker-Multihost.**
Der Remote-Scanner `bin/blerp.js` ist `src/scanProcess.ts` als eigenständiger TCP-Server: Er schickt Advertisements als JSON-Zeilen an genau einen Client, ohne Rückkanal, ohne Authentifizierung und ohne Verschlüsselung.
- **Für den Empfang ist er ein Gateway wie die anderen.** Seit 2026-11-24 kann `ble` mehrere Remote-Scanner gleichzeitig nutzen, parallel zum lokalen Stick und zu gelieferten Gateways (Setting `remoteServers`, Gateway-ID `server:<host>:<port>`). Duplikat-Erkennung und „bester Empfang“ greifen dadurch automatisch.
- **Für Verbindungen zu Geräten wird `blerp.js` nicht ausgebaut.** Das bräuchte ein eigenes Protokoll in beide Richtungen (gegen die Grundsätze), und über ein ungesichertes TCP-Socket könnte jeder im LAN auf Geräte schreiben und Firmware einspielen. Dazu kommen die bekannten Probleme von `noble` beim gleichzeitigen Scannen und Verbinden.
- **Ein Linux-Rechner wird zum vollwertigen Gateway über ioBroker-Multihost.** Auf ihm läuft eine zweite Instanz (`ble.1`) mit lokalem Stick. Sie dekodiert nicht selbst, sondern liefert ihre Advertisements über die Gateway-Schnittstelle an `ble.0` und beantwortet dessen `gatt:*`-Befehle mit ihrem Stick, genau wie `esphome` es für ESP32-Proxies tut. Transport, Rechte, Updates und Logs übernimmt ioBroker, ein neues Protokoll entsteht nicht. Das setzt lokales GATT voraus und ist deshalb Teil von Phase 6.
- `ble` bleibt dabei bei E7: `ble.0` kennt `ble.1` nur als Lieferanten wie jeden anderen. Die Weiterleitung ist eine Einstellung von `ble.1` („Advertisements weiterleiten an“), ohne Sonderfall in `ble.0`.

---

## 3. Interne Schnittstellen

Umgesetzt sind `Transport` und `TransportContext` (`src/transports/transport.ts`), `PeripheralInfo` (`src/lib/advertisement.ts`), `GatewayRegistry` und `DeviceRegistry`. Sie weichen von der ursprünglichen Skizze ab: Transporte bekommen ihre Abhängigkeiten als `TransportContext` und melden Gateways bei der `GatewayRegistry`, statt Events zu senden. Maßgeblich ist der Code.

Für Phase 2 kommen `GattLink`, `GattSession` und `ConnectionManager` hinzu. Ihre genaue Form steht in `docs/spec-phase-2-gatt.md`, Schritt B6. Die Idee dahinter:

- Ein **Link** ist eine offene Verbindung über genau ein Gateway und kennt nur Handles.
- Eine **Session** legt UUIDs darüber: Wer sie nutzt, nennt Service und Characteristic und weiß nicht, über welches Gateway die Verbindung läuft.
- Der **Connection Manager** sorgt dafür, dass pro Gerät immer nur ein Auftrag läuft, wählt das Gateway und trennt die Verbindung in jedem Fall wieder.

Für Phase 3 ist ein Driver-Interface vorgesehen. Das Folgende ist eine **Skizze, nicht verbindlich**. Die Spezifikation von Phase 3 legt es fest:

```ts
// drivers/driver.ts – aktive Geräteprotokolle
export interface Driver {
	name: string;
	matches(peripheral: PeripheralInfo): boolean;                 // z. B. pvvx-Custom-Format / BTHome mit pvvx-Kennung
	defineObjects(address: string): StateObjectDefinition[];      // Buttons, Statusanzeigen
	onStateChange?(address: string, stateId: string, val: unknown, ctx: DriverContext): Promise<void>;
	onSchedule?(ctx: DriverContext): Promise<void>;               // periodisch / Ereignisse
}
```

---

## 4. API für andere Adapter (`sendTo`)

Das Folgende ist das **Zielbild für Phase 5** und noch nicht verbindlich. Umgesetzt sind `getGateways` und `getDevices`. Phase 2 bringt drei Einzelbefehle ohne Session (`discoverServices`, `readCharacteristic`, `writeCharacteristic`), siehe Spezifikation B8.

Request/Response über `sendToAsync("ble.0", command, payload)`:

| Befehl | Payload → Ergebnis |
|---|---|
| `getGateways` | → `[{ id, type, connected, freeSlots }]` |
| `getDevices` | `{ filter? }` → `[{ address, name, gateways: [{ id, rssi, lastSeen }] }]` |
| `connect` | `{ address, timeoutMs?, preferGateway? }` → `{ sessionId, gatewayId, mtu }` |
| `disconnect` | `{ sessionId }` |
| `getServices` | `{ sessionId }` → Services/Characteristics/Properties |
| `read` | `{ sessionId, service, characteristic }` → `{ data: base64 }` |
| `write` | `{ sessionId, service, characteristic, data: base64, withResponse? }` |
| `subscribe` / `unsubscribe` | `{ sessionId, service, characteristic }` |
| `subscribeAdvertisements` / `unsubscribeAdvertisements` | `{ filter: { addresses?, serviceUuids?, manufacturerIds? } }` → `{ subscriptionId }` |

Push-Richtung (Notifications, Advertisements): `ble` schickt `sendTo(<abonnierende Instanz>, "ble:notify" | "ble:advertisement", payload)`.

- **Leases mit Ablaufzeit:** Sessions und Abos verfallen ohne `keepalive` nach etwa 30 s. Das verhindert verwaiste Verbindungen, wenn der aufrufende Adapter abstürzt. Zusätzlich hört `ble` auf `system.adapter.<x>.alive` und räumt auf, sobald der Abonnent stirbt.
- **Advertisements werden gebündelt** (zum Beispiel alle 500 ms ein Array) und nur gefiltert ausgeliefert. Ein „alles abonnieren“ ohne Filter wird abgelehnt oder stark gedrosselt.
- Die Fehlercodes werden einheitlich: `NOT_FOUND`, `NO_GATEWAY`, `TIMEOUT`, `BUSY`, `GATT_ERROR`, `SESSION_EXPIRED`.
- Die API wird in `docs/api.md` dokumentiert, mit Beispiel-Code für Fremdadapter.

---

## 4a. Gateway-Schnittstelle (`ble-gateway/1`)

Über diese Schnittstelle liefern andere Adapter BLE-Pakete bei `ble` ab. Sie läuft komplett über `sendTo`. Die Typen liegen als `gateway-protocol.ts` in `ble`. Liefernde Adapter kopieren die Datei. Ein eigenes npm-Paket lohnt sich erst, wenn es mehrere Lieferanten gibt.

### Stufe 1: Pakete abliefern (reiner Empfang)

Der liefernde Adapter schickt die Pakete, sobald er welche hat:

```ts
sendTo("ble.0", "gateway:advertisements", {
	gatewayId: "proxy-og", // eindeutig innerhalb des Absenders
	items: [{ address, addressType, rssi, data /* AD-Rohdaten, base64 */ }],
});
```

Mehr muss ein passives Gateway nicht können.

- **Keine Anmeldung.** `ble` legt ein unbekanntes Gateway beim ersten Paket an. Die ID ist `<absender>:<gatewayId>`, zum Beispiel `esphome.0:proxy-og`.
- **Bündelung.** Pro Gateway kommt höchstens ca. alle 250 ms ein Aufruf.
- **Scan-Response.** `data` darf Advertisement und Scan-Response hintereinander enthalten, beide dürfen aber auch als getrennte Einträge kommen. `ble` merkt sich pro Gerät Name, Sendeleistung und Service-UUIDs und ergänzt sie in späteren Paketen, so wie noble es beim lokalen Controller tut. Service- und Herstellerdaten bleiben pro Paket, wie sie ankommen.
- **Offline-Erkennung.** Ein Gateway gilt als offline, wenn 60 s lang nichts kommt oder `system.adapter.<absender>.alive` auf false geht.
- **Der Absender prüft nicht, ob `ble` läuft.** Er schickt die Pakete einfach ab, sobald die Weiterleitung konfiguriert ist. Läuft `ble` gerade nicht, gehen sie verloren. Das schadet nicht, weil die Sensoren ohnehin alle paar Sekunden neu senden. Ohne konfigurierte Weiterleitung ändert sich am Verhalten von `esphome` nichts.

### Stufe 2: aktive Verbindungen (optional)

Ein Gateway, das GATT-Verbindungen aufbauen kann, meldet das mit `gateway:announce` an. `ble` schickt dann `gatt:*`-Befehle an die Instanz, die das Gateway gemeldet hat. Verbindungsenden und Notifications meldet der Lieferant mit `gateway:connectionState` und `gateway:notification`.

**Die Befehle, Payloads, Fehlercodes und Timeouts stehen verbindlich in `docs/spec-phase-2-gatt.md`, Teil A.** Gegenüber früheren Fassungen dieses Plans gilt dort:

- `gatt:subscribe` statt `gatt:setNotify`. Ausschalten gibt es nicht, das Abo endet mit der Verbindung. Den CCCD-Descriptor schreibt `ble` danach selbst mit `gatt:writeDescriptor` (anfangs machte das der Lieferant; verschoben, weil der Lieferant nur durchreichen soll).
- Descriptors: nur Schreiben, mit `gatt:writeDescriptor` (für den CCCD). Lesen von Descriptors gibt es nicht.
- `gatt:writeSequence` kommt mit Phase 4, verbindlich in `docs/spec-phase-4-pvvx-ota.md`, Teil A. Gateways melden es als Feature (`features: ["writeSequence"]`) in `gateway:announce`.
- `gateway:connectionState` meldet nur unverlangte Verbindungsenden. Das Ergebnis eines Verbindungsaufbaus ist die Antwort auf `gatt:connect`.
- `gatt:connect` trägt den `epoch` von `ble`, damit der Lieferant einen Neustart von `ble` erkennt.

### Regeln

- **Adressen** werden als MAC-String in Kleinbuchstaben mit Doppelpunkten übertragen, genau wie heute im `ble`-Adapter. Die Umrechnung aus dem `uint64` der ESPHome-API übernimmt `esphome`.
- **Der liefernde Adapter interpretiert keine Bluetooth-Inhalte.** Es gibt dort kein Parsing von AD-Daten, keine UUID-Logik und keine Gateway-Auswahl. Ausnahme ist die Liste der Services mit Handles, weil sie 1:1 aus der API kommt.
- **Aufräumen ohne Lease (nur Stufe 2).** Erst für aktive Verbindungen muss der Absender wissen, ob `ble` läuft. Geht `system.adapter.ble.0.alive` auf false, trennt der liefernde Adapter alle GATT-Verbindungen, die er für `ble` geöffnet hat. Die Antwort auf `gateway:announce` enthält außerdem den Startzeitpunkt von `ble` (`epoch`). Ändert er sich, wurde `ble` neu gestartet, und der Absender trennt die alten Verbindungen ebenfalls.
- **Versionsprüfung.** Bei unbekannter Major-Version antwortet `ble` auf `gateway:announce` mit `UNSUPPORTED_PROTOCOL`. Der Absender schreibt dann eine Warnung ins Log und bietet keine aktiven Verbindungen an.
- **Fehler** haben die Form `{ error: { code, message } }`. Die Codes stehen in der Spezifikation von Phase 2, Abschnitt A3.
- **Mehrere `ble`-Instanzen.** Der Absender liefert an genau eine Instanz. Welche das ist, steht in seiner Konfiguration.
- **Größenordnung:** 3 Proxies × 60 Geräte × ca. 1 Advertisement/s ergeben ca. 180 Advertisements/s. Gebündelt sind das nur ca. 4–12 `sendTo`/s, das ist für die States-DB unkritisch. GATT-Einzeloperationen kosten zwei Wege durch die DB (einige ms). Für Zeitsync ist das irrelevant, OTA läuft über `gatt:writeSequence`.

---

## 5. pvvx-Driver (erster Anwendungsfall)

Das Protokoll steht in `docs/pvvx-protocol.md`, abgeleitet aus Firmware, Web-Flasher und `utils/ble_ota.py`. Was davon die ursprünglichen Annahmen dieses Abschnitts ändert:

- **Die Uhr des Geräts kennt keine Zeitzone.** `0x23` setzt einen Sekundenzähler, den das Display direkt als Uhrzeit anzeigt. Gesendet wird deshalb die lokale Zeit als Unix-Sekunden (UTC plus Abstand zu UTC). Nach jeder Zeitumstellung geht die Uhr eine Stunde falsch, bis sie neu gesetzt wird. Das bestätigt den Auslöser „Änderung des UTC-Offsets“ in 5.1.
- **Version und Modell kommen aus `0x55`.** Die Antwort enthält die Firmware-Version (BCD) und die Hardware-ID. Die Hardware-ID bestimmt das Image, nicht der Gerätename.
- **Die Images kommen aus `firmware.json`** im Firmware-Repo (Index = Hardware-ID), nicht aus GitHub-Releases. Original-Firmware des Herstellers spielen wir nie ein.
- **Nur Images bis 128 KiB.** Größere brauchen ein erweitertes Update (`0x73`), das die Schlüssel und den Messwertspeicher des Geräts löscht. Das sendet der Driver nie.
- **Geräte mit PIN-Code sind nicht erreichbar**, weil sie Pairing verlangen. Der Driver meldet das als Fehler.
- **Erkennen nur über eine Verbindung.** Aus den Advertisements ist ein pvvx-Gerät nicht sicher zu erkennen. Der Driver behandelt nur Geräte, die der Benutzer ausgewählt hat, und prüft sie beim ersten Verbinden mit `0x55`.
- **Erfolg eines Updates** prüft man nach dem Neustart des Geräts mit einer neuen Verbindung und `0x55`. Die Advertisements enthalten die Version nicht.
- **Ein Update sind etwa 5400 Pakete** mit höchstens 16 s Pause dazwischen. Ohne `gatt:writeSequence` wären das über 6000 Wege durch die States-DB.

### 5.1 Zeitsynchronisierung

> Die Umsetzung legt `docs/spec-phase-3-pvvx-time.md` fest und weicht hier ab: Die States liegen unter `<mac>.pvvx.*` (`syncTime`, `lastTimeSync`, `timeDeviation`, `firmwareVersion`, `hardwareId`, `lastError`). Es gibt keinen Schwellwert für die Abweichung, die Uhr wird bei jedem Sync gestellt. Die Zeitumstellung wird jede Minute über den Offset erkannt, ohne eigenen Timer auf den Übergang. Die Geräte werden nacheinander gestellt, nicht parallel.

States pro Gerät:
- `time.sync` (Button)
- `time.lastSync` (ts)
- `time.drift` (s, read)
- `time.autoSync` (bool)

Auslöser:
1. Adapterstart (gestaffelt, nicht alle Geräte gleichzeitig).
2. Intervall (konfigurierbar, Standard 24 h).
3. **Änderung des UTC-Offsets.** Ein Timer wird auf den nächsten DST-Übergang gesetzt. Zusätzlich wird jede Minute `new Date().getTimezoneOffset()` geprüft, als Absicherung gegen Änderungen der Systemzeit. Ändert sich der Offset, werden alle Geräte zeitnah synchronisiert, gestaffelt über den Connection Manager.
4. Drift über einem Schwellwert. Dazu wird vor dem Setzen die Zeit gelesen.

Alles läuft als `withSession(address, …, { priority: low })`. Ein laufendes OTA-Update blockiert, ein Sync wartet.

### 5.2 Firmware-Updates (OTA)

> Die Umsetzung legt `docs/spec-phase-4-pvvx-ota.md` fest und weicht hier ab: Die States liegen unter `<mac>.pvvx.firmware*` (`firmwareAvailable`, `firmwareUpdate`, `firmwareProgress`, `firmwareStatus`, `firmwareError`), die Version bleibt `pvvx.firmwareVersion` aus Phase 3. Instanzweit gibt es `pvvx.updateAll` und `pvvx.checkFirmware`. Eigene Images aus dem Dateispeicher kommen später. Der Akku wird aus `<mac>.battery` gelesen, ohne aktuellen Wert gibt es kein Update. Fehlgeschlagene Updates werden nicht automatisch wiederholt.

States:
- `firmware.version` (read, über `0x55`)
- `firmware.available`
- `firmware.update` (Button)
- `firmware.progress` (%)
- `firmware.status`

Dazu kommt instanzweit `firmware.updateAll`.

- **Quelle der Firmware:** `firmware.json` im Repo von pvvx, Index ist die Hardware-ID (siehe `docs/pvvx-protocol.md`, 6.3). Optional eine Datei im ioBroker-Dateispeicher (`ble.0/firmware/…`), per Admin hochgeladen.
- **Vorab-Prüfungen:**
  - Modell bzw. Hardwareversion passt zum Image,
  - Akku über 40 % (laut pvvx-Hinweis für LYWSD03MMC),
  - Image ≤ 128 KB,
  - RSSI des besten Gateways über einem Schwellwert.
- **Rollout:** streng seriell, ein Gerät nach dem anderen. Pro Gerät eine Session mit hoher Priorität und langem Timeout. Bricht ein Gerät ab, wird das gemeldet und der Rollout läuft weiter. Ein abgebrochenes OTA lässt laut pvvx die alte Firmware intakt.
- Nach dem Update neu verbinden, mit `0x55` die neue Version prüfen, danach die Zeit synchronisieren.

---

## 6. Konfiguration, Objekte, Admin

- **Konfiguration `ble` (`native`):**
  - `localScanner` (an/aus, Standard an, siehe E8) und `hciDevice` (wie heute)
  - `remoteServers`: Liste der Remote-Scanner (`bin/blerp.js`), ersetzt seit 2026-11-24 das einzelne `server`, siehe E9
  - pvvx-Driver: `autoTimeSync`, `timeSyncIntervalH`, `minBatteryForOta`
  - Für Gateways gibt es nichts zu konfigurieren. Sie erscheinen von selbst, sobald ein Adapter Pakete liefert.
- **Konfiguration `esphome`:**
  - „BLE-Advertisements weiterleiten an“ mit Auswahl der `ble`-Instanz (`bleForwardInstance`). Ohne Auswahl wird nichts weitergeleitet, das ist der Standard.
  - Einen Schalter pro Gerät gibt es nicht. Abonniert werden nur Geräte, die sich als Bluetooth-Proxy melden.
- **Migration:** Bestehende Konfigurationen bleiben gültig. Solange kein Adapter Pakete liefert, verhält sich `ble` exakt wie heute.
- **Neue Instanz-Objekte in `ble`:**
  - `gateways.<absender>_<gatewayId>.connected`
  - `gateways.<absender>_<gatewayId>.freeSlots`
  - `gateways.<absender>_<gatewayId>.lastAdvertisement`
  - `info.connection` = mindestens ein Transport aktiv
- **Geräteobjekte:** unverändert. Neu kommen optional `<device>.gateway` und die Driver-States hinzu.
- **Admin `ble`:** Die React-UI zeigt die gemeldeten Gateways nur lesend an. Langfristig lohnt sich ein Umstieg auf `jsonConfig`, das ist aber nicht Teil dieses Vorhabens.
- **Abhängigkeit:** `ble` braucht den `esphome`-Adapter nicht. Umgekehrt braucht die Weiterleitung in `esphome` eine `ble`-Version mit `ble-gateway/1`. Das wird keine harte Abhängigkeit, weil die Weiterleitung optional ist.
- `io-package.json`: Die Mindestversion von `js-controller` sollte realistisch angehoben werden (heute `>=1.4.2`). Die Beschreibung wird angepasst, weil der Adapter nicht mehr nur ein Beacon-Monitor ist.

---

## 7. Umsetzung in Phasen

Jede Phase ist für sich releasefähig.

**Stand der Umsetzung:** siehe die Tabelle am Anfang dieses Dokuments. Was in Phase 0 bis 1b gebaut wurde, steht in den Abschnitten „Umgesetzt“ am Ende dieses Kapitels.

| Phase | Inhalt | Ergebnis / Abnahme | Größe |
|---|---|---|---|
| **0: Refactoring ohne Verhaltensänderung** | Aus `main.ts` werden `scanner/` (Dedupe, Drosselung, Plugin-Dispatch) und `transports/noble-local`, `noble-remote` extrahiert. `PeripheralInfo` wird ein eigener Typ. Dazu Unit-Tests für den Dispatch mit einem Fake-Transport. | Bestehende Tests sind grün, und identische Objekte und States entstehen im manuellen Test mit einem echten Dongle. | M |
| **1a: Gateway-Schnittstelle in `ble` (Empfang)** | `gateway-protocol.ts`, Befehl `gateway:advertisements`, Transport `remote-gateway`, AD-Parser (mit Unit-Tests gegen echte Pakete), Registry mit Gateway pro Gerät, Dedupe, Offline-Erkennung. Dazu der Hub-Betrieb ohne lokalen Stick (E8). | Ein Testskript schickt aufgezeichnete Pakete per `sendTo` an `ble.0`. Die Sensoren landen mit korrekter MAC in den bestehenden Objekten, ohne doppelte Dekodierung. Das funktioniert auch auf einem Host ohne Bluetooth-Hardware und ohne `noble`. | L |
| **1b: `esphome` liefert Pakete** (PR in `ioBroker.esphome`) | Spike in `@2colors/esphome-native-api` (E7), Advertisement-Abo am ESP, sobald die Weiterleitung konfiguriert ist, Bündelung, Konfigurationsoption. | pvvx-/BTHome-Sensoren aus drei Stockwerken erscheinen in `ble`. Ohne konfigurierte Weiterleitung verhält sich `esphome` wie bisher. | S–M |
| **2: GATT-Kern** | Spezifikation: `docs/spec-phase-2-gatt.md`. `ble`: `gateway:announce`, `connections/` mit Link, Session und Connection Manager (ein Auftrag pro Gerät, Gateway-Auswahl, Timeouts, nächstes Gateway bei Fehler), drei Einzelbefehle über `sendTo`. `esphome`: `gateway:announce` mit freien Plätzen, die `gatt:*`-Befehle, Meldung von Verbindungsenden und Notifications, Aufräumen, wenn `ble` stoppt oder neu startet. | Eine Characteristic eines Thermometers wird über einen entfernten Proxy gelesen und geschrieben. Zwei Anfragen an dasselbe Gerät laufen nacheinander. Stirbt `ble`, baut `esphome` die Verbindungen ab. | L |
| **3: pvvx-Zeitsync** (umgesetzt) | Spezifikation: `docs/spec-phase-3-pvvx-time.md`. `drivers/pvvx`: Geräte aus einer Liste in den Einstellungen, Zeit lesen und setzen, Version und Hardware-ID lesen, Auslöser Start, Intervall, Zeitumstellung und Knopf, Wiederholungen nach Fehlern. | Eine simulierte Zeitumstellung (Offset gemockt) stellt alle Geräte nacheinander neu, und `pvvx.timeDeviation` zeigt die Abweichung vor dem Stellen. | M |
| **4: pvvx-OTA** (umgesetzt) | `esphome`: `gatt:writeSequence`. `ble`: Firmware-Verwaltung, Vorab-Prüfungen, serieller Rollout, Fortschritt. | Ein Testgerät wird über einen Proxy erfolgreich geflasht, und ein absichtlicher Abbruch lässt das Gerät funktionsfähig. | L |
| **5: Externe API** | Vollständige `sendTo`-API (Abschnitt 4) mit Leases, Advertisement-Abos und Doku. | Ein Beispieladapter oder -skript liest per API ein Characteristic und erhält Notifications. | M |
| **6 (optional): Lokales GATT und Weiterleitung** | BlueZ über D-Bus oder noble als Connect-fähiger Transport. Dazu der Weiterleitungsmodus (E9): Eine Instanz liefert ihre Advertisements an eine andere `ble`-Instanz und beantwortet deren `gatt:*`-Befehle mit dem lokalen Stick. | Der lokale Dongle kann als Gateway für Sessions dienen. Ein Raspberry Pi mit `ble.1` im ioBroker-Multihost ist für `ble.0` ein Gateway mit Verbindungen, wie ein ESPHome-Proxy. | L |
| **später** | Verschlüsselte BTHome-Pakete (Bindkey pro Gerät), Identitätsauflösung für rotierende Adressen (IRK). | n/a | n/a |

Den PoC aus der Diskussion („ESPHome-Proxy, GATT-Verbindung über `sendToAsync`, lesen und schreiben“) decken die Phasen 1 und 2 ab. Phase 0 lohnt sich trotzdem vorab: Sie ist klein und verhindert, dass der Umbau in den 544 Zeilen von `main.ts` landet.

Phase 1a braucht den `esphome`-Adapter nicht: Die Schnittstelle lässt sich mit einem Skript und aufgezeichneten Paketen testen. Phase 1b ist danach ein kleiner PR in `ioBroker.esphome`, der parallel zu Phase 2 laufen kann.

### Umgesetzt (Phase 0 und 1a)

| Modul | Inhalt |
|---|---|
| `src/lib/advertisement.ts` | Eigener Typ `PeripheralInfo`, unabhängig von `noble` |
| `src/lib/ad-parser.ts` | Parser für die rohen AD-Strukturen |
| `src/lib/gateway-protocol.ts` | Typen der Gateway-Schnittstelle, ohne Abhängigkeiten, zum Kopieren |
| `src/transports/` | `noble-local` (Kindprozess), `noble-remote` (Option `server`), `remote-gateway` (`gateway:advertisements`) |
| `src/gateways/gateway-registry.ts` | Alle Quellen, ihr Online-Status, die States `gateways.*` und `info.connection` |
| `src/devices/device-registry.ts` | Welches Gateway empfängt welches Gerät wie gut, Dedupe |
| `src/scanner/` | Verarbeitung der Advertisements (vorher `onDiscover` in `main.ts`), Service-Filter |
| `src/api/message-handler.ts` | `sendTo`-Befehle |

Abweichungen vom Plan:

- **Service-Filter für gelieferte Pakete.** Der lokale Scanner filtert schon beim Scannen auf die überwachten Services. Für Pakete von Gateways wendet `ble` dieselbe Regel selbst an. Sonst würde bei „Neue Geräte erlauben“ jedes BLE-Gerät in Reichweite eines Proxys angelegt.
- **`getGateways` und `getDevices` gibt es schon jetzt** (geplant für Phase 5), weil die Tests sie brauchen.
- **Kein State `<device>.gateway`.** Welches Gateway ein Gerät am besten empfängt, liefert vorerst nur `getDevices`.
- **Der Remote-Server (Option `server`) verbindet sich neu**, wenn die Verbindung abbricht. Vorher ist der Adapter in diesem Fall abgestürzt und wurde neu gestartet.
- **Admin:** Es gibt die Option „Bluetooth-Adapter dieses Hosts verwenden“. Die Anzeige der Gateways fehlt noch.
- **`gatewayTimeout`** (Sekunden, Standard 60) ist eine Einstellung ohne Feld in der Admin-UI. Die Tests setzen sie auf 2.

Integrationstests liegen in `test/integrationTests/`, nach dem Muster des `v2`-Branches von `ioBroker.esphome`: Jede Suite exportiert `runTests(suite)` und ist in `index.js` registriert. Sie starten den echten Adapter in einer Test-Installation und liefern Pakete so, wie es ein anderer Adapter tut, per `sendTo`. Hardware brauchen sie nicht.

| Suite | Prüft |
|---|---|
| `hub_mode_tests.js` | Betrieb ohne lokalen Bluetooth-Adapter, und mit aktiviertem Adapter auf einem Host ohne Hardware |
| `gateway_advertisement_tests.js` | Echte Pakete (BTHome, Xiaomi, RuuviTag, unbekanntes Gerät) bis zu den States, ungültige Nachrichten, neue Geräte, Service-Filter |
| `multi_gateway_tests.js` | Dasselbe Gerät über mehrere Gateways: einmal dekodiert, bester RSSI |
| `gateway_lifecycle_tests.js` | Gateway erscheint, geht offline (Timeout, Absender gestoppt) und kommt zurück |

Noch offen aus E8: Was passiert, wenn die Installation der `osDependencies` fehlschlägt.

### Umgesetzt: mehrere Remote-Scanner (2026-11-24, außerhalb der Phasen)

- **Setting `remoteServers`:** Liste aus `host`, `host:port` oder `[ipv6]:port` (Standard-Port 8734), getrennt durch Komma, Semikolon, Leerzeichen oder Zeilenumbruch (`src/transports/server-list.ts`). Ungültige Einträge werden mit Warnung übergangen.
- **Ein Gateway pro Server:** `server:<host>:<port>`, mit States unter `gateways.server_<host>_<port>`.
- **Parallel zu allen anderen Quellen:** Die Server laufen zusammen mit dem lokalen Stick und den gelieferten Gateways. Bis 0.14 schloss ein konfigurierter Server den lokalen Stick aus.
- **Migration:** Das alte Setting `server` wird beim Start nach `remoteServers` verschoben, und `localScanner` wird auf `false` gesetzt. Das alte Verhalten bleibt damit erhalten. Die Migration ist nötig, weil js-controller beim Upgrade `localScanner: true` aus den neuen Defaults ergänzt.
- **Service-Filter:** gilt jetzt auch für Remote-Server, wie für gelieferte Gateways.
- **`info.driverState`:** schreibt nur noch der lokale Stick oder, wenn er aus ist, der einzige Remote-Server.
- **Logs:** Ein nicht erreichbarer Server wird einmal als Warnung gemeldet, danach nur noch im Debug-Log, bis er wieder erreichbar ist.
- **Tests:** `src/transports/server-list.test.ts` (Parsen, Migration) und `test/integrationTests/remote_server_tests.js` mit einem nachgebauten Server (`fakeScanServer.js`, dasselbe Zeilenprotokoll wie `blerp.js`): zwei Server gleichzeitig, Duplikate, Service-Filter, Ausfall und Wiederverbindung, Migration.

`bin/blerp.js` selbst ist unverändert. Im Build-Skript `build:server` stand noch der alte Paketname `@abandonware/noble` als extern, korrigiert auf `@stoprocent/noble`.

### Umgesetzt (Phase 1b, in `ioBroker.esphome`)

Branch `ccr-ble-gateway-forwarding` in `DrozmotiX/ioBroker.esphome`, auf Basis von `v2`.

- **`src/lib/bleForwarder.ts`:** Abonniert die Advertisements an jedem Gerät, das Raw-Advertisements kann (`bluetoothProxyFeatureFlags`, Bit 5), bei jeder neuen Verbindung. Die Pakete werden pro Proxy 250 ms gesammelt und dann als eine Nachricht an `ble` geschickt, höchstens 500 pro Nachricht.
- **Gateway-ID ist der ESPHome-Name** des Geräts, in `ble` also zum Beispiel `esphome.0:proxy-og`.
- **Wiederholungen:** Dieselbe Payload desselben BLE-Geräts wird pro Batch einmal geschickt, mit dem zuletzt gemessenen RSSI.
- **Leerer Batch als Lebenszeichen:** Ein Proxy meldet sich direkt nach dem Abonnieren und danach alle 30 s mit einem leeren Batch, wenn er nichts empfängt. Sonst würde `ble` ihn nach 60 s als offline führen, obwohl er läuft.
- **Kein Rückkanal:** `esphome` wartet auf keine Antwort und prüft nicht, ob `ble` läuft.
- **Tests:** Unit-Tests bauen die Nachrichten mit den Protobuf-Klassen der Bibliothek. Die Integrations-Suite `ble_forwarding_tests.js` startet den Adapter gegen einen nachgebauten Proxy (`fakeBluetoothProxy.js`, echtes API-Protokoll auf `127.0.0.1:6053`) und liest die Nachrichten mit, die an `ble.0` gehen. Die Host-Plattform des E2E-Geräts hat kein Bluetooth, deshalb der Nachbau.

Noch nicht getestet ist der Weg mit einem echten ESP32 und mit beiden Adaptern in einer Installation.

### Teststrategie

- **Unit:**
  - AD-Parser,
  - UUID-Normalisierung,
  - Dedupe und Gateway-Auswahl (Hysterese),
  - Connection-Manager-Queue (Fake-Transport mit kontrollierbaren Latenzen und Fehlern),
  - pvvx-Befehle kodieren und dekodieren,
  - DST-Trigger (gemockte Zeit).
- **Integration:**
  - In `ble` wird die Gateway-Schnittstelle direkt getestet: Der Test schickt die Befehle aus §4a mit aufgezeichneten Paketen. Für den Connection Manager gibt es ein **Fake-Gateway**, das die `gatt:*`-Befehle beantwortet und Abbrüche simuliert. Damit kommt die CI ohne Hardware aus.
  - In `esphome` wird die Weiterleitung gegen eine gemockte `esphome-native-api`-Verbindung getestet (Bündelung, Aufräumen der GATT-Verbindungen, wenn `ble` stoppt).
  - Der bestehende `test/integration` bleibt erhalten.
- **Hardware:** ein Proxy und ein Thermometer als Mindest-Setup für die Phasen 2 bis 4.

---

## 8. Risiken und offene Punkte

1. **Schnittstelle zwischen zwei Adaptern.** `esphome` hängt von der Gateway-Schnittstelle in `ble` ab. Gegenmittel:
   - Der Befehl für den reinen Empfang ist klein und bleibt stabil.
   - Der aktive Teil trägt eine Versionsnummer (`ble-gateway/1`), die bei `gateway:announce` geprüft wird.
   - Innerhalb einer Major-Version gibt es nur erweiternde Änderungen.

   Mit den Maintainern von `ioBroker.esphome` (DrozmotiX) sollte früh abgestimmt werden, dass die Weiterleitung dort hineinkommt.
2. **Aufräumen über Adaptergrenzen.** Verwaiste GATT-Verbindungen am ESP belegen Slots. Dagegen helfen die Überwachung von `alive` und der `epoch` aus `gateway:announce` (§4a). Das muss explizit getestet werden: Prozess-Kill von `ble` während eines laufenden OTA.
3. **Ein Bluetooth-Client pro ESPHome-Proxy.** Innerhalb von ioBroker ist der Konflikt aufgelöst, weil nur `esphome` verbunden ist. Andere Systeme (zum Beispiel ein parallel laufendes Home Assistant am selben Proxy) können weiterhin kollidieren. Das gehört ins README.
4. **Aktive Verbindungen am ESP32.** Es gibt nur wenige Slots (typisch 3). Das ESPHome-Setup braucht `bluetooth_proxy: active: true`. Coexistence von WLAN und BLE kann bei OTA (lange Verbindung, viele Writes) die Stabilität drücken. Ethernet-ESP32 (zum Beispiel Olimex POE) sind deshalb zu bevorzugen und zu dokumentieren.
5. **pvvx-Protokolldetails.** Payloads für Zeit und OTA sind im README nicht spezifiziert und müssen aus `TelinkMiFlasher.html` und `ble_ota.py` übernommen werden. Ein Risiko sind Unterschiede zwischen Firmwareversionen. Deshalb Version auslesen und gegen eine bekannte Liste prüfen.
6. **Lasten bei vielen Proxies.** Jedes Advertisement kommt N-fach an. Dedupe muss vor dem Decoder und vor allen DB-Zugriffen passieren (der heutige `onDiscover` macht pro Paket mehrere `getStateAsync`/`objectExists`).
7. **Verhältnis zu Upstream.** Das Repo ist ein Fork von `AlCalzone/ioBroker.ble`. Vor Phase 1 sollte geklärt werden, ob die Änderungen upstream gehen (dann Phase 0 als eigenen PR anbieten) oder der Fork eigenständig released wird.
8. **Hub-Betrieb ohne Bluetooth-Hardware.** Die Gateway-Schnittstelle braucht in `ble` keine nativen Module und keine `cap_net_raw`-Rechte. Die nötigen Änderungen stehen in E8. Offen ist dort nur das Verhalten der `osDependencies` bei fehlgeschlagener Installation.
9. **Remote-Scanner ohne Absicherung.** `blerp.js` spricht Klartext-TCP ohne Authentifizierung und lauscht standardmäßig auf allen Interfaces. Für Advertisements ist das vertretbar, die kann jeder in Funkreichweite mitlesen. Das README weist darauf hin. Für Verbindungen wird er deshalb nicht ausgebaut (E9).

---

## 9. Nächste konkrete Schritte

Phase 2 bis 4 sind umgesetzt und nur gegen Fakes getestet. Offen, in dieser Reihenfolge:

1. **Hardware-Test** mit einem ESP32-Proxy (`bluetooth_proxy: active: true`), einem pvvx-Thermometer und beiden Adaptern (Branches `ccr-526ea66e-ih5nlm` und `ccr-ble-gateway-gatt`) in einer Installation: Weiterleitung, Anmeldung des Proxys mit freien Plätzen, `discoverServices`/`readCharacteristic`, Zeitsync per Knopf `pvvx.syncTime`. Zu klären: CCCD-Schreiben nach Notify (Phase 2) und die offenen Punkte aus `docs/pvvx-protocol.md`, Abschnitt 9, vor allem die Schreibart (`PVVX_WRITE_WITH_RESPONSE`).
2. Gefundene Fehler beheben, Ergebnisse in `docs/pvvx-protocol.md`, Abschnitt 9, eintragen.
3. Den Branch `ccr-ble-gateway-gatt` in `ioBroker.esphome` als PR gegen `main` stellen und mit den Maintainern abstimmen. Für `ioBroker.ble` klären, ob der PR an das Original-Repo geht.
4. Mit den Ergebnissen aus Punkt 1 die Konstanten H1 bis H5 aus `docs/spec-phase-4-pvvx-ota.md`, Abschnitt 0, prüfen und anpassen, dann ein echtes Firmware-Update über einen Proxy, auch mit absichtlichem Abbruch.

---

## 10. Für später

### pvvx-Geräte mit PIN-Code (Pairing mit Passkey)

**Problem.** Ist an einem pvvx-Thermometer ein PIN-Code gesetzt, verlangen die Befehls- und die OTA-Characteristic eine verschlüsselte Verbindung mit authentifiziertem Pairing. Die Gegenseite muss dabei die 6-stellige PIN eingeben (`docs/pvvx-protocol.md`, Abschnitt 2, Regel 3). Zeitsync und Firmware-Update gehen deshalb heute nicht. Messwerte sind nicht betroffen, die Advertisements bleiben unverschlüsselt bzw. werden mit dem Bindkey entschlüsselt.

**Stand der Bausteine.**
- Die ESPHome-API kennt Pairing (`BluetoothDeviceRequest` mit `BLUETOOTH_DEVICE_REQUEST_TYPE_PAIR`/`_UNPAIR`, Antwort `BluetoothDevicePairingResponse`). `@2colors/esphome-native-api` bietet `pairBluetoothDeviceService(address)`.
- Es fehlt die PIN: Die Anfrage enthält nur die Adresse, und `bluetooth_proxy` beantwortet die Passkey-Anfrage des ESP32-Stacks (`ESP_GAP_BLE_PASSKEY_REQ_EVT` → `esp_ble_passkey_reply`) nicht.

**Variante A, ohne Änderung an ESPHome (zuerst an echter Hardware ausprobieren).**
- Im YAML des Proxys `esp32_ble: io_capability: keyboard_only` und ein `ble_client` für die MAC des Thermometers mit `auto_connect: false` und `on_passkey_request` → `passkey_reply` mit der festen PIN.
- Offen und nur mit Hardware zu klären: ob der `ble_client` die Passkey-Anfrage auch beantwortet, während der Proxy die Verbindung hält.
- `ioBroker.esphome`: Befehl `gatt:pair` auf `pairBluetoothDeviceService` abbilden, Feature `pair` in `gateway:announce` (etwa ½–1 Tag mit Tests).
- `ioBroker.ble`: `gatt:pair` in `ble-gateway/1` (erweiternd, §8 Punkt 1). Bei „insufficient authentication“ pairen und erneut versuchen, für solche Geräte nur Gateways mit `pair` wählen (etwa 1 Tag mit Tests).
- Nachteil: Die PIN steht pro Gerät im YAML jedes Proxys.

**Variante B, PIN über die API (sauber).**
- ESPHome: PIN-Feld in der Pairing-Anfrage. Die Proxy-Verbindung merkt sich die PIN und beantwortet damit die Passkey-Anfrage (grob 100 Zeilen C++ und `api.proto`). Upstream betrifft das auch Home Assistant und `aioesphomeapi`: Review dauert Wochen bis Monate, Annahme offen. Für den Eigengebrauch geht es als `external_components`-Fork.
- `@2colors/esphome-native-api`: neue `api.proto` übernehmen, PIN-Parameter für das Pairing (Upstream-PR oder Fork).
- `ioBroker.esphome` und `ioBroker.ble` wie bei A, aber mit PIN im Befehl. In `ble` eine PIN pro Gerät in der Konfiguration, verschlüsselt wie die BTHome-Bindkeys.
- Grob 3–5 Tage eigene Arbeit, die Dauer bestimmen die Upstream-Reviews.

**Für beide Varianten.**
- Das Bonding wird auf jedem ESP gespeichert: Jeder Proxy pairt einmal selbst, danach wird ohne PIN verschlüsselt. Die Zahl der Bonds pro ESP ist begrenzt (vermutlich etwa 15, prüfen).
- Nach Neu-Flashen des Thermometers oder geänderter PIN muss das Pairing gelöst und neu aufgebaut werden. Dafür braucht es Fehlerbehandlung (`gatt:unpair`).

**Vorgehen.** Erst Variante A an einem Thermometer mit PIN testen (nur YAML). Klappt das Pairing, Variante A in `esphome` und `ble` umsetzen. Variante B nur, wenn mehrere Nutzer PIN-geschützte Geräte brauchen.
