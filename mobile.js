// Shared public assets for the desktop server and the bundled Cloudflare Worker.
const { deflateSync, crc32 } = require('node:zlib')

// Render the four-tile mark at each launcher size without external image dependencies.
function tileIcon(size) {
  const word = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b }
  const chunk = (name, data) => {
    const bytes = Buffer.concat([Buffer.from(name), data])
    return Buffer.concat([word(data.length), bytes, word(crc32(bytes))])
  }
  const stride = 1 + size * 3
  const pixels = Buffer.alloc(size * stride)
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = (x + y + 1 - size) / size
      const v = (y - x) / size
      const inside = [u, v].every(n => Math.abs(n) > .024 && Math.abs(n) < .34)
      const color = !inside ? 0x132343 : v < 0 && u < 0 ? 0xffb370 :
        u > 0 && v > 0 ? 0x82acff : 0xfff9ed
      pixels.writeUIntBE(color, y * stride + 1 + 3 * x, 3)
    }
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', Buffer.concat([word(size), word(size), Buffer.from([8, 2, 0, 0, 0])])),
    chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))])
}

const manifest = {
  id: '/', name: 'Showroom ERP', short_name: 'Showroom', start_url: '/', scope: '/',
  display: 'standalone', background_color: '#f4f6fb', theme_color: '#132343',
  icons: [192, 512].map(n => ({
    src: '/tile-' + n + '.png', sizes: n + 'x' + n, type: 'image/png', purpose: 'any maskable'
  }))
}

// Handle navigation failures only. Never cache API responses or queue business writes.
const serviceWorker = `
self.addEventListener('fetch', event => {
  if (event.request.mode !== 'navigate' || event.request.method !== 'GET') return
  event.respondWith(fetch(event.request).catch(() => new Response(
    '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Showroom offline</title>' +
    '<main style="font:18px system-ui;color:#132343;padding:10vw"><h1>Showroom ERP</h1>' +
    '<p>Cannot reach the showroom. Reconnect to check current stock and recent transactions.</p>' +
    '<a href="/" style="color:inherit">Try again</a></main>',
    {status: 503, headers: {'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'}}
  )))
})
`
module.exports = {
  '/app.webmanifest': ['application/manifest+json', JSON.stringify(manifest)],
  '/sw.js': ['text/javascript', serviceWorker],
  ...Object.fromEntries([180, 192, 512].map(n =>
    ['/tile-' + n + '.png', ['image/png', tileIcon(n).toString('base64')]]))
}
