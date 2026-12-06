// Функция-посредник для приложения «Дневник тренировок».
// Принимает запросы от приложения, проверяет пароль, ходит в Yandex AI Studio
// и хранит данные приложения в подключённом бакете Object Storage.
//
// Переменные окружения: API_KEY, FOLDER_ID, APP_PASSWORD.
// Бакет подключается к функции с точкой монтирования `data`.
// Среда выполнения: Node.js 22, точка входа: index.handler, таймаут 60 секунд.

'use strict';

var https = require('https');
var fs = require('fs');
var path = require('path');

var STORAGE = '/function/storage/data';
var DATA_FILE = path.join(STORAGE, 'fitlog.json');
var BACKUPS = path.join(STORAGE, 'backups');
var KEEP_BACKUPS = 30;

var CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type'
};

function reply(code, obj) {
  return {
    statusCode: code,
    headers: Object.assign({}, CORS, { 'Content-Type': 'application/json; charset=utf-8' }),
    body: JSON.stringify(obj)
  };
}

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

function post(url, headers, body) {
  return new Promise(function (resolve, reject) {
    var u = new URL(url);
    var data = Buffer.from(JSON.stringify(body));
    var req = https.request({
      hostname: u.hostname, path: u.pathname + u.search, method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json', 'Content-Length': data.length }, headers)
    }, function (res) {
      var chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () {
        var text = Buffer.concat(chunks).toString('utf8');
        var parsed = null;
        try { parsed = JSON.parse(text); } catch (e) { parsed = { message: text.slice(0, 300) }; }
        resolve({ status: res.statusCode, data: parsed });
      });
    });
    req.setTimeout(55000, function () { req.destroy(new Error('таймаут запроса')); });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

function errText(d) {
  d = d || {};
  return (d.error && d.error.message) || d.message || JSON.stringify(d).slice(0, 300);
}

// ---------- хранилище ----------

function storageReady() {
  try { return fs.statSync(STORAGE).isDirectory(); } catch (e) { return false; }
}

function loadData() {
  if (!storageReady()) return reply(500, { error: 'Хранилище не подключено: проверьте бакет с точкой монтирования data в настройках функции' });
  try {
    if (!fs.existsSync(DATA_FILE)) return reply(200, { data: null });
    return reply(200, { data: JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) });
  } catch (e) {
    console.error('load', e);
    return reply(500, { error: 'Не удалось прочитать данные: ' + e.message });
  }
}

function saveData(data) {
  if (!storageReady()) return reply(500, { error: 'Хранилище не подключено: проверьте бакет с точкой монтирования data в настройках функции' });
  if (!data || typeof data !== 'object') return reply(400, { error: 'Нет данных для сохранения' });
  try {
    var text = JSON.stringify(data);
    fs.writeFileSync(DATA_FILE, text);
    // Раз в день отдельная копия, хранится последние KEEP_BACKUPS дней.
    try {
      if (!fs.existsSync(BACKUPS)) fs.mkdirSync(BACKUPS);
      var day = new Date().toISOString().slice(0, 10);
      var b = path.join(BACKUPS, 'fitlog-' + day + '.json');
      if (!fs.existsSync(b)) {
        fs.writeFileSync(b, text);
        var old = fs.readdirSync(BACKUPS).filter(function (n) { return /^fitlog-.*\.json$/.test(n); }).sort();
        old.slice(0, Math.max(0, old.length - KEEP_BACKUPS)).forEach(function (n) {
          try { fs.unlinkSync(path.join(BACKUPS, n)); } catch (e) {}
        });
      }
    } catch (e) { console.error('backup', e); }
    return reply(200, { ok: true });
  } catch (e) {
    console.error('save', e);
    return reply(500, { error: 'Не удалось сохранить данные: ' + e.message + '. Проверьте, что бакет подключён не только для чтения' });
  }
}

// ---------- ИИ ----------

// Скриншот: текст читает Yandex Vision OCR, разбирает YandexGPT.
async function ocr(img, env) {
  var m = String(img).match(/^data:image\/(\w+);base64,(.*)$/);
  if (!m) return '';
  var mime = m[1].toLowerCase() === 'png' ? 'PNG' : 'JPEG';
  for (var attempt = 0; attempt < 4; attempt++) {
    var o = await post('https://ocr.api.cloud.yandex.net/ocr/v1/recognizeText',
      { Authorization: 'Api-Key ' + env.API_KEY, 'x-folder-id': env.FOLDER_ID },
      { mimeType: mime, languageCodes: ['ru', 'en'], model: 'page', content: m[2] });
    if (o.status === 429) { await sleep(1500 * (attempt + 1)); continue; }
    if (o.status < 200 || o.status >= 300) {
      var e = new Error('Распознавание текста ответило ' + o.status + ': ' + errText(o.data));
      e.status = o.status; throw e;
    }
    var ta = o.data && o.data.result && o.data.result.textAnnotation;
    return (ta && ta.fullText) || '';
  }
  throw new Error('Распознавание текста перегружено (429), попробуйте через минуту');
}

async function ask(req, env) {
  var prompt = String(req.prompt);
  var images = Array.isArray(req.images) ? req.images.slice(0, 8) : [];

  if (images.length) {
    var texts = [];
    for (var i = 0; i < images.length; i++) {
      if (i) await sleep(1100); // не больше одного запроса в секунду
      texts.push('--- Часть ' + (i + 1) + ' ---\n' + await ocr(images[i], env));
    }
    var joined = texts.join('\n');
    if (!joined.replace(/--- Часть \d+ ---/g, '').trim()) return reply(200, { text: '{}' });
    prompt += '\n\nВместо картинок ниже текст, распознанный с них по порядку (таблицы превратились в строки, восстанови структуру по смыслу):\n' + joined;
  }

  var r = await post('https://ai.api.cloud.yandex.net/v1/chat/completions',
    { Authorization: 'Api-Key ' + env.API_KEY },
    { model: 'gpt://' + env.FOLDER_ID + '/yandexgpt/latest', messages: [{ role: 'user', content: prompt }], temperature: 0.2, max_tokens: 4000 });
  if (r.status < 200 || r.status >= 300) {
    console.error('AI error', r.status, errText(r.data));
    return reply(502, { error: 'Yandex AI ответил ' + r.status + ': ' + errText(r.data) });
  }
  var choice = r.data && r.data.choices && r.data.choices[0];
  return reply(200, { text: (choice && choice.message && choice.message.content) || '' });
}

// ---------- вход ----------

module.exports.handler = async function (event) {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };

  var env = process.env;
  if (!env.API_KEY || !env.FOLDER_ID || !env.APP_PASSWORD) return reply(500, { error: 'В функции не заданы API_KEY, FOLDER_ID или APP_PASSWORD' });

  var req;
  try {
    var raw = event.isBase64Encoded ? Buffer.from(event.body || '', 'base64').toString('utf8') : event.body;
    req = JSON.parse(raw || '{}');
  } catch (e) {
    return reply(400, { error: 'Неверный формат запроса' });
  }
  if (req.password !== env.APP_PASSWORD) return reply(401, { error: 'Неверный пароль приложения' });

  try {
    if (req.action === 'load') return loadData();
    if (req.action === 'save') return saveData(req.data);
    if (!req.prompt) return reply(400, { error: 'Пустой запрос' });
    return await ask(req, env);
  } catch (e) {
    console.error(e);
    return reply(502, { error: e.status ? e.message : 'Не удалось связаться с Yandex AI: ' + e.message });
  }
};
