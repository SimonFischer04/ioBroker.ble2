# Plan: Proxy-Schicht in `ioBroker.ble-gateway`

Status: Entwurf, abgestimmt in Diskussion, nichts davon in `ble-gateway` umgesetzt · Stand 2026-12-13

Bezug: [ioBroker/ioBroker.ble-gateway#72](https://github.com/ioBroker/ioBroker.ble-gateway/issues/72). Vorarbeit in diesem Repo: PR #132 (Gateway-Schnittstelle, GATT, pvvx) und PR #133 (Scan-Response, Duplikate, Paketzähler).

Dieses Dokument ergänzt `docs/plan-bluetooth-infrastructure.md`. Dort steht, warum `ble` überhaupt Pakete von anderen Adaptern annimmt (Entscheidungen E1–E8, Phasen 0–4). Hier steht, wohin dieser Teil umziehen soll und was dabei schon entschieden ist.

![Datenfluss zwischen Empfängern, ble-gateway und ble](ble-gateway-flow.png)

---

## 1. Ziel

Heute macht `ble` (dieser Fork, ble2) zwei Dinge:

1. **Empfang und Verwaltung der Empfänger:** Pakete von ESPHome-Proxies, Shelly-Geräten, TCP-Scannern und dem lokalen HCI-Dongle annehmen, Rohbytes zerlegen, Advertisement und Scan-Response zusammenführen, Duplikate verwerfen, für GATT den besten Empfänger wählen.
2. **Decodieren und Objekte:** Plugins (BTHome, Xiaomi, RuuviTag, ATC/pvvx, SwitchBot, …) werten die Pakete aus, `ble` legt Objekte und States an und schreibt die Werte.

Teil 1 soll in den Adapter `ioBroker.ble-gateway` wandern. `ble` bleibt dann ein Adapter mit Decodern und Objekten. So können auch andere Adapter die Bluetooth-Pakete nutzen, ohne `ble` zu brauchen, und die Empfänger müssen nur an einer Stelle verwaltet werden.

## 2. Wer macht was

| Aufgabe | `ble-gateway` | `ble` |
|---|---|---|
| Empfänger anbinden (ESPHome über `esphome`, Shelly, TCP-Scanner, lokales HCI) | ja | nein |
| AD-Rohbytes zerlegen (Name, Service-UUIDs, Service-Daten, Herstellerdaten) | ja, dieselbe Funktion für lokale und entfernte Pakete | nein |
| Advertisement + Scan-Response zusammenführen | ja, feldweise wie Home Assistant (§5) | nein |
| Byte-gleiche Pakete verwerfen | ja, gleiche Bytes von beliebiger Quelle innerhalb 1 s nur einmal (§6) | nein |
| RSSI je Empfänger erfassen | ja, vor der Duplikatprüfung | nein |
| Filter je Abonnent, Pakete verteilen (`blePacket`) | ja | abonniert |
| GATT: Empfänger wählen, Verbindungen, `writeSequence` | ja | ruft auf |
| Protokollzähler (BTHome-Paketnummer, Xiaomi-Frame-Counter, …) | nein | ja, pro Plugin (§6) |
| Gerätedaten decodieren | nein | ja |
| Objekte und States pro Gerät | nein, nur `info.*` | ja |
| Karte / Anwesenheit (welcher Empfänger hört welches Gerät wie stark) | liefert Quelle und RSSI je Empfänger | wertet aus |

Grundsätze:

- **`ble-gateway` bleibt schlank.** Keine Konfiguration pro Gerät, keine Objekte pro Gerät, nur Zustände unter `info.*` (Empfänger online, Anzahl Abonnenten usw.).
- **Der Empfänger interpretiert nichts.** `esphome` und andere Lieferanten reichen die Rohbytes durch, wie es auch Home Assistant mit bleak-esphome tut. Zerlegt wird im Gateway, mit derselben Funktion wie für lokale HCI-Pakete.
- **Jedes Paket trägt seine Quelle** und die Liste der Empfänger mit ihrem RSSI. `ble` braucht das für die Karte und für die Wahl des GATT-Empfängers.

## 3. Datenfluss

```
ESP32-Proxy ─(Native API)─> esphome ─┐
Shelly (BLE-Script) ─────────────────┤
TCP-Scanner (ESP32 / OpenMQTTGateway)┼─> ble-gateway ── blePacket ──> ble (Decoder, Objekte)
lokaler HCI-Dongle ──────────────────┘        │                      └> andere Adapter
                                              └─ gatt:* <──────────── ble (pvvx-Zeit, OTA)
```

1. Der Lieferant schickt gebündelt `gateway:advertisements` (höchstens ca. alle 250 ms je Empfänger, Schlüssel `address|data`).
2. Das Gateway zerlegt die Rohbytes, führt Scan-Responses zusammen, erfasst RSSI je Empfänger und verwirft Kopien.
3. Jeder Abonnent bekommt die Pakete, die zu seinem Filter passen, als `blePacket`.
4. Für aktive Verbindungen wählt das Gateway den Empfänger mit freien Plätzen und dem besten RSSI und leitet `gatt:*` weiter.

## 4. Schnittstellen (alle über `sendTo`)

### 4.1 Lieferanten → Gateway

Unverändert aus `ble-gateway/1` (`docs/plan-bluetooth-infrastructure.md` §4a und `docs/spec-phase-2-gatt.md`):

- `gateway:advertisements` `{ gatewayId, items: [{ address, addressType, rssi, data }] }`, `data` sind die AD-Rohbytes (base64). Advertisement und Scan-Response dürfen hintereinander in einem Eintrag oder als getrennte Einträge kommen.
- `gateway:announce` für Empfänger mit GATT: freie Plätze, `features` (z. B. `writeSequence`), Protokollversion. Antwort mit `epoch`.
- `gateway:connectionState`, `gateway:notification` für unverlangte Verbindungsenden und Notifications.
- Befehle vom Gateway an den Lieferanten: `gatt:connect`, `gatt:disconnect`, `gatt:discoverServices`, `gatt:read`, `gatt:write`, `gatt:writeDescriptor`, `gatt:subscribe`, `gatt:writeSequence`.

### 4.2 Abonnenten ↔ Gateway

- `subscribe` mit Filter (Adressen, Service-UUIDs, Hersteller-IDs, Namensmuster). Das Gateway schickt danach `blePacket`.
- `blePacket` enthält das zerlegte Paket (Name, Service-UUIDs, Service-Daten, Herstellerdaten, Sendeleistung), die Quelle und `receptions: [{ receiver, rssi }]`. Optional die Rohbytes für Abonnenten, die selbst zerlegen wollen.
- `gattConnect`, `gattRead`, `gattWrite`, `gattSubscribe`, `gattWriteSequence`, `gattDisconnect` und Rückmeldung `gattNotify`. Das Gateway wählt den Empfänger, der Abonnent kann einen bevorzugen.

### 4.3 Direkter Modus

Ein Abonnent kann einen Empfänger exklusiv nutzen (z. B. für ein Firmware-Update), angezeigt über `usedResources`. Andere Abonnenten bekommen in der Zeit keine GATT-Plätze auf diesem Empfänger.

## 5. Advertisement und Scan-Response zusammenführen

Hintergrund zu den Pakettypen:

- **Advertisement:** sendet das Gerät regelmäßig, höchstens 31 Byte Nutzdaten.
- **Scan Request:** schickt ein Empfänger nur beim aktiven Scannen.
- **Scan Response:** die Antwort darauf, weitere 31 Byte, oft mit dem Namen.
- **Extended Advertising** (Bluetooth 5): bis 1650 Byte, im Proxy-Betrieb bisher selten.

Lokal führt noble Advertisement und Scan-Response zusammen, weil es den Pakettyp aus dem HCI-Ereignis kennt. Die ESPHome-Firmware verwirft diesen Typ (`esp32_ble_tracker.cpp`: `ble_evt_type` wird nicht übertragen, `adv.data_len = adv_data_len + scan_rsp_len`), auch `BluetoothLERawAdvertisement` in `api.proto` hat kein Feld dafür. Das Gateway muss also ohne Typ auskommen.

Entscheidung: so wie Home Assistant (habluetooth, `BaseHaRemoteScanner._async_on_advertisement_internal`), feldweise je Adresse:

- **Name:** der längste je gesehene, bei gleicher Länge der neueste.
- **Service-UUIDs:** Vereinigung (höchstens 32).
- **Sendeleistung:** der neueste Wert.
- **Service- und Herstellerdaten werden nicht übernommen.** Home Assistant trägt sie weiter, `ble` bewusst nicht: Ein Plugin würde sonst alte Messwerte aus einem früheren Paket als neue lesen. Plugins, die Daten aus beiden Paketen brauchen, merken sich das selbst (Beispiel: SwitchBot merkt sich, welche Geräte Meter sind, und liest Temperatur und Feuchte dann aus den Herstellerdaten allein).
- Gedächtnis: 10 min je Gerät, höchstens 4096 Geräte.

Umgesetzt in diesem Repo als `src/lib/advertisement-merger.ts`. Zieht mit ins Gateway.

Später sinnvoll: bei ESPHome vorschlagen, den Pakettyp in `BluetoothLERawAdvertisement` mitzuschicken. Dann könnte das Gateway wie noble auf die Scan-Response warten.

## 6. Duplikate

Drei Stufen, jede mit eigener Aufgabe:

1. **Bündelung beim Lieferanten** (250 ms, Schlüssel `address|data`). Spart nur `sendTo`-Aufrufe.
2. **Gateway: gleiche Bytes von beliebiger Quelle innerhalb 1 s nur einmal.** Verglichen werden Service- und Herstellerdaten. Lokal und entfernt laufen durch denselben Codepfad. Ein Gerät, das drei Proxies hören, wird so einmal ausgewertet. 1 s reicht, weil Sensoren das gleiche Paket meist im Abstand von 100 ms bis 1 s wiederholen. Home Assistant vergleicht ohne Zeitgrenze und prüft die Erreichbarkeit getrennt. Wenn das Gateway unveränderte Pakete später länger zurückhält, muss es die Erreichbarkeit ebenso getrennt melden.
   - **RSSI wird vorher erfasst.** Auch eine verworfene Kopie zeigt, dass dieser Empfänger das Gerät hört und wie stark. Das braucht die GATT-Auswahl, die Karte und die Anwesenheit.
3. **Plugins: Protokollzähler**, gemeinsam über `PacketCounters` (`src/plugins/lib/packet-counter.ts`), Verfahren wie bthome-ble in Home Assistant: Innerhalb von 4 s nach dem letzten ausgewerteten Paket wird nur eine neuere Nummer angenommen (Schritt 1 bis ein Viertel des Zahlenraums minus 1, Überlauf beachtet), nach 4 s jede.
   - BTHome: Paketnummer (8 Bit)
   - Xiaomi MiBeacon: Frame-Counter (8 Bit)
   - RuuviTag Format 5: Sequenznummer (16 Bit)
   - ATC/pvvx: Zähler im Paket (8 Bit)

Stufe 3 bleibt in `ble`, weil nur das Plugin den Zähler kennt. Sie fängt auch Wiederholungen ab, die mehr als 1 s auseinanderliegen, zum Beispiel einen Tastendruck, den das Gerät über mehrere Sekunden wiederholt.

**Werte schreiben:** Jedes neue Paket schreibt alle Werte. `ts` zeigt damit, wann zuletzt ein Paket kam, `lc` setzt js-controller nur bei geänderten Werten. Es gibt keine Sonderbehandlung für Ereignisse mehr: Wo ein Ereignis nur einmal zählen darf, hat das Protokoll einen Zähler.

## 7. Was aus `ble` umzieht

| Heute in `ble` | Ziel |
|---|---|
| AD-Parser (Rohbytes → Felder) | `ble-gateway` |
| `src/lib/advertisement-merger.ts` | `ble-gateway` |
| Duplikatprüfung in `src/devices/device-registry.ts`, RSSI je Empfänger | `ble-gateway` |
| Empfängerverwaltung, Offline-Erkennung (`src/transports/remote-gateway.ts`) | `ble-gateway` |
| GATT-Routing, Wahl des Empfängers, `writeSequence` | `ble-gateway` |
| TCP-Scanner (Remote-Scanner) | `ble-gateway` |
| Lokaler HCI-Zugriff über noble | `ble-gateway` |
| Plugins, `PacketCounters`, Objekte, pvvx-Zeitsync und OTA | bleibt in `ble` |

`gateway-protocol.ts` ist heute in jedem Lieferanten kopiert. Mit dem Umzug sollte es ein npm-Paket werden, damit die Kopien nicht auseinanderlaufen.

## 8. Offene Punkte (für #72)

1. Protokoll von `ble-gateway/1` (dieses Repo) und der bestehenden Schnittstelle von `ble-gateway` angleichen.
2. `writeSequence` in `ble-gateway` aufnehmen (für pvvx-OTA).
3. `blePacket` um Quelle und `receptions` (Empfänger + RSSI) erweitern.
4. Bündelung von `blePacket` an Abonnenten (bei ca. 180 Paketen/s).
5. Optional die Rohbytes im `blePacket`.
6. Zusammenführen und Duplikatprüfung ins Gateway, RSSI vor dem Verwerfen erfassen.
7. Unveränderte Pakete drosseln statt ganz verwerfen, damit die Erreichbarkeit stimmt.
8. TCP-Scanner ins Gateway verschieben.
9. `gateway-protocol.ts` als npm-Paket.
10. Vorschlag an ESPHome: Pakettyp in `BluetoothLERawAdvertisement`.
11. Hardware-Test mit echtem ESP32-Proxy, pvvx-Thermometer und allen Adaptern.
12. Später: Pairing mit PIN (`gatt:pair`), siehe `docs/plan-bluetooth-infrastructure.md` §10.

`DrozmotiX/ioBroker.esphome` PR #572 (GATT-Weiterleitung) wartet, bis die Richtung mit `ble-gateway` abgestimmt ist.

## 9. Quellen

- ESPHome: `esphome/components/esp32_ble_tracker/esp32_ble_tracker.cpp`, `esphome/components/api/api.proto` (`BluetoothLERawAdvertisement`)
- noble 1.18.2: `lib/hci-socket/gap.js`
- Home Assistant: habluetooth `base_scanner.py` und `manager.py`, bleak-esphome, bthome-ble (`_skip_old_or_duplicated_advertisement`), xiaomi-ble, ruuvitag-ble
- Dieses Repo: PR #132, PR #133
