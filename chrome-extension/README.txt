rmfakecloud PDF Pusher (Manifest V3 — Ready to Load in Chrome)
==============================================================

No build step or npm install is required.

1. Unzip this archive so that manifest.json sits directly inside the extracted folder.
2. Open Chrome and go to: chrome://extensions
3. Turn ON "Developer mode" (top-right toggle).
4. Click "Load unpacked" and select this folder (the folder containing manifest.json).
5. Pin "rmfakecloud PDF Pusher" to the toolbar, click it, and open "Settings" to customize:
   - Your rmfakecloud server Base URL
   - Upload endpoint path (e.g. /api/v1/upload, /upload, etc.)
   - HTTP method (POST or PUT)
   - Upload body format (Multipart form-data with custom field names, or Raw PDF binary)
   - Default target folder
   - Authentication (Bearer token, Browser session cookie, Custom HTTP header, Basic auth, or None)
   - Extra custom HTTP headers
   - Dark/Light/System theme and folder-override memory
