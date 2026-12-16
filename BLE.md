# BLE 藍牙印表機串接器設計

讓 POS 網頁直接連接低功耗藍牙（Bluetooth Low Energy）熱感印表機
（例如 Fun Print 相容的迷你印表機）列印收據，不經伺服器、不用安裝 App。

## 架構

```
POS 網頁 (GitHub Pages, HTTPS)
  └─ BlePrinter 模組 (index.html 內)
       ├─ connect()      Web Bluetooth 選裝置 → GATT 連接 → 掃描服務
       ├─ pickCharacteristic()  挑可寫入的 characteristic
       ├─ writeBytes()   分段寫入（每段 180 bytes，間隔 12ms）
       ├─ receiptCanvas() 收據畫成 384 點寬圖片
       └─ canvasToEscPos() 圖片轉 ESC/POS 點陣指令 (GS v 0)
            ↓ BLE GATT 寫入
       迷你熱感印表機 (58mm / 384 dots)
```

## 連接流程

1. 使用者在 POS 頁點「連接印表機」（Web Bluetooth 必須由使用者手勢觸發）
2. `navigator.bluetooth.requestDevice({ acceptAllDevices: true, optionalServices: [...] })`
   列出附近 BLE 裝置，由使用者選擇印表機
3. GATT 連接後 `getPrimaryServices()` 掃描全部服務
4. 挑選可寫入（write / writeWithoutResponse）的 characteristic，
   優先順序為常見印表機通道：
   `2AF1`（18F0 服務，常見於中國迷你印表機）、`FF02`、`FFE1`、`FFF1`、
   Nordic UART `6E400002`
5. 斷線時自動更新狀態；結帳後若已連接且開啟自動列印，直接印收據

## 列印方式

- 收據先在 canvas 上排版（店名、品項、折扣、總計、付款、實收、找零），
  寬度 384 點（58mm 熱感紙標準）
- 轉成黑白點陣，以 ESC/POS `GS v 0` 指令分段（每段 128 列）送出
- 用圖片而非文字指令，中文與符號不會因印表機字庫編碼（GBK/Big5）亂碼
- 結尾走紙 4 行，方便撕紙（多數迷你機無切刀）

## 限制

- 需要支援 Web Bluetooth 的瀏覽器：Android Chrome、桌面 Chrome/Edge
- iPhone Safari 不支援網頁藍牙；iOS 需改用原生 App 或廠商 App（如 Fun Print）
- 頁面必須是 HTTPS（GitHub Pages 符合）
- 每次重新整理頁面後需重新點一次連接（瀏覽器安全限制）
- 印表機一次只能連一個 App；若 Fun Print App 佔用中，網頁會連不上，
  先關閉該 App 再連

## 之後可擴充

- 條碼掃描槍（BLE HID 或序列埠模式）加入購物車
- 標籤列印（商品標籤、價格牌）共用同一條 BLE 通道
- 若需 iOS 支援：把網頁包成 App（Capacitor + BLE 外掛），後端不變
