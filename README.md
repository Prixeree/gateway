---
title: WhatsApp Gateway & AI Service
emoji: 💬
colorFrom: green
colorTo: indigo
sdk: docker
app_port: 7860
---

# 💬 WhatsApp Gateway & AI Agent Service

A lightweight, multi-tenant WhatsApp gateway and AI assistant platform powered by Google Gemini 3.x, Baileys, and Express.

## 🌟 Key Features Included
- **Zero Database Required**: Uses Baileys `useMultiFileAuthState` to save session credentials in the local `auth_info/` directory.
- **Dual Login Methods**:
  1. **Web QR Code**: Visit `http://localhost:4000` to see and scan the live auto-refreshing QR code.
  2. **8-Digit Pairing Code**: Enter your phone number on the web dashboard or via API to connect without a camera.
- **Send Text Messages**: Send text to individuals or groups with simulated typing delays (`composing...`).
- **Send Files & Media**: Send images, PDFs, videos, and documents from a remote URL, local path, or base64.
- **Inbound Webhook Support**: Forward incoming messages to an external URL (`WEBHOOK_URL`).
- **Auto-Reconnect & Keep-Alive**: Automatically reconnects upon network drops or session disconnections.
- **Interactive Web UI**: Built-in test console at `http://localhost:4000` to test connection, sending messages, and sending files.

---

## 🚀 How to Run

```bash
cd mini-wa
node server.js
```

Then open **[http://localhost:4000](http://localhost:4000)** in your browser.

---

## 📡 API Reference

### 1. Check Status
- **Method:** `GET /status`
- **Response:**
  ```json
  {
    "status": "CONNECTED",
    "connected": true,
    "user": {
      "id": "1234567890:1@s.whatsapp.net",
      "phone": "1234567890",
      "name": "My Name"
    },
    "hasQr": false
  }
  ```

### 2. Request 8-Digit Pairing Code
- **Method:** `POST /pair`
- **Body:**
  ```json
  {
    "phone": "62812345678"
  }
  ```
- **Response:**
  ```json
  {
    "success": true,
    "pairingCode": "ABCD-1234"
  }
  ```

### 3. Send Text Message
- **Method:** `POST /send-text`
- **Body:**
  ```json
  {
    "to": "62812345678",
    "text": "Hello from WhatsApp Microservice!",
    "typingDelay": 1500
  }
  ```

### 4. Send File / Document / Media
- **Method:** `POST /send-file`
- **Body (From URL):**
  ```json
  {
    "to": "62812345678",
    "fileUrl": "https://example.com/invoice.pdf",
    "fileName": "invoice.pdf",
    "caption": "Here is your invoice",
    "mimetype": "application/pdf"
  }
  ```
- **Body (From Local Path):**
  ```json
  {
    "to": "62812345678",
    "filePath": "/path/to/invoice.pdf",
    "fileName": "invoice.pdf"
  }
  ```

### 5. Logout & Clear Session
- **Method:** `POST /logout`
