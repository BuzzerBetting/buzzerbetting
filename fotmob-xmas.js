// Generates FotMob's `x-mas` request header, ported from fotmob.com's _app bundle.
// header = base64( JSON{ body:{url, code, foo, buildTime}, signature } )
// signature = MD5( JSON(body) + SECRET ).toUpperCase()
// `url` is the site-relative path+query ("/api/data/matches?date=..."), as the browser sends it.
// FOO / BUILD_TIME / SECRET are baked into FotMob's JS and change on each site deploy;
// if requests start returning 401 with x-mas-rejected: build-too-old / bad-signature, re-extract
// them from https://www.fotmob.com/_next/static/chunks/pages/_app-*.js (search "x-mas").
const crypto = require('crypto');

const FOO = 'production:2597dd6a101388eab506c0a21fa1a8c8677a7f0a';
const BUILD_TIME = '1796195422075';
const SECRET = '19e9574a16319875954fa233bf21638ba864929fcb1ddc163865e760429f692e';

function xMas(url, nowMs = Date.now()) {
  const u = url.replace(/^https?:\/\/(www\.)?fotmob\.com/i, '');
  const body = { url: u, code: nowMs, foo: FOO, buildTime: BUILD_TIME };
  const signature = crypto.createHash('md5').update(JSON.stringify(body) + SECRET).digest('hex').toUpperCase();
  return Buffer.from(JSON.stringify({ body, signature }), 'utf8').toString('base64');
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

// Headers for a FotMob API call (absolute or relative URL).
function fotmobHeaders(url, extra = {}) {
  return { 'User-Agent': UA, 'Accept': 'application/json', 'Referer': 'https://www.fotmob.com/', 'x-mas': xMas(url), ...extra };
}

module.exports = { xMas, fotmobHeaders };
