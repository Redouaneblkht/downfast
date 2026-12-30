# DownFast

موقع توليد أكواد رقمية قصيرة من روابط تحميل APK، لاستخدامها في تطبيق DownFast.

- `POST /api/codes` {url} -> {code}
- `GET /api/codes/:code` -> {url}
- `GET /:code` -> redirect

تشغيل: `node server.js` (Node >= 18، بلا تبعيات). النشر على Render عبر render.yaml.
