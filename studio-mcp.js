const express = require('express');
const multer = require('multer');
const fs = require('node:fs');
const path = require('node:path');
const { randomBytes, randomUUID, createHash } = require('node:crypto');
const sharp = require('sharp');
const { z } = require('zod');
const { modelDurations } = require('./video-catalogue');
const { RESTORE_VINTAGE_PHOTO_PROMPT } = require('./public/image-presets');
const { uploadAppUri, claudeWidgetDomain, loadUploadApp, registerUploadApp } = require('./image-upload-app');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');

const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
const MB = 1024 * 1024;
const MAX_BATCH_RUNS = 20;
const ID = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const jobId = z.string().regex(new RegExp(`^${ID}$`));
const assetId = z.string().regex(new RegExp(`^${ID}(?::(?:[0-9]|1[0-3])(?::svg)?)?$`));
const aspectRatios = ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9'];
const maxUpload = { image: 50 * MB, video: 200 * MB, audio: 10 * MB };
const isRatio = /^([1-9]\d*):([1-9]\d*)$/;
const idString = z.string().min(1).max(120);

function parseAccounts(value) {
  if (!value) return new Map();
  let parsed;
  try { parsed = JSON.parse(value); }
  catch { throw new Error('MCP_ACCOUNTS_JSON må være gyldig JSON.'); }
  const accounts = z.array(z.strictObject({
    id: z.string().regex(/^[a-zA-Z0-9_-]{1,40}$/),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    imagesPerDay: z.number().int().min(0).max(100).nullable().default(10),
    videoUsdPerDay: z.number().min(0).max(100).default(3)
  })).max(30).safeParse(parsed);
  if (!accounts.success) throw new Error('Ugyldig MCP_ACCOUNTS_JSON. Se README.');
  const indexed = new Map(accounts.data.map(account => [account.sha256, account]));
  if (indexed.size !== accounts.data.length || new Set(accounts.data.map(account => account.id)).size !== accounts.data.length) {
    throw new Error('MCP-kontoer må ha unike ID-er og nøkkelhasher.');
  }
  return indexed;
}

function saveJson(file, value) {
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function formatMatches(width, height, ratio) {
  if (!width || !height || !isRatio.test(ratio)) return null;
  const [w, h] = ratio.split(':').map(Number);
  return Math.abs((width * h) / (height * w) - 1) <= .02;
}

function createStudioMcp({ readEnv, videoStudio, generateImages, reserveImageRuns, validateImageRequest, imageCatalogue, defaultImageModel, directory }) {
  const router = express.Router();
  const accounts = parseAccounts(readEnv('MCP_ACCOUNTS_JSON'));
  if (!accounts.size) {
    router.use((req, res) => res.sendStatus(404));
    return { router };
  }

  const isProduction = readEnv('NODE_ENV') === 'production' || Boolean(readEnv('RAILWAY_ENVIRONMENT_ID'));
  const configuredUrl = readEnv('MCP_PUBLIC_URL');
  const baseUrl = configuredUrl ? new URL(configuredUrl) : null;
  if ((isProduction && !baseUrl) || (baseUrl && (
    (isProduction ? baseUrl.protocol !== 'https:' : !['http:', 'https:'].includes(baseUrl.protocol)) ||
    baseUrl.username || baseUrl.password || baseUrl.search || baseUrl.hash || baseUrl.pathname !== '/'))) {
    throw new Error('Sett MCP_PUBLIC_URL til appens opprinnelse, for eksempel https://studio.example.com.');
  }

  const uploadApp = loadUploadApp();
  const quotes = new Map();
  const grants = new Map();
  const runningImages = new Map();
  const imageBatchAccount = readEnv('MCP_IMAGE_BATCH_ACCOUNT_ID');
  const videoStarts = new Set();
  const ownersDir = path.join(directory, 'owners');
  const ownerDir = owner => path.join(ownersDir, owner);
  const jobDir = (owner, id) => path.join(ownerDir(owner), 'images', id);
  const batchFile = (owner, id) => path.join(ownerDir(owner), 'image-batches', `${id}.json`);
  const uploadsDir = owner => path.join(ownerDir(owner), 'uploads');
  const tempDir = path.join(directory, 'temp');
  fs.rmSync(tempDir, { recursive: true, force: true });
  fs.mkdirSync(tempDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(ownersDir, { recursive: true, mode: 0o700 });

  function cleanExpired() {
    const now = Date.now();
    for (const entries of [quotes, grants]) {
      for (const [id, entry] of entries) if (entry.expires < now && !entry.busy) entries.delete(id);
    }
    for (const owner of fs.readdirSync(ownersDir, { withFileTypes: true })) {
      if (!owner.isDirectory()) continue;
      const uploads = uploadsDir(owner.name);
      if (!fs.existsSync(uploads)) continue;
      for (const item of fs.readdirSync(uploads, { withFileTypes: true })) {
        const info = path.join(uploads, item.name);
        if (item.isDirectory() && fs.statSync(info).mtimeMs + DAY < now) fs.rmSync(info, { recursive: true, force: true });
      }
    }
  }
  cleanExpired();
  const timer = setInterval(cleanExpired, 15 * MINUTE);
  timer.unref();

  function media(owner, id) {
    if (!assetId.safeParse(id).success) return;
    const [uuid, index, variant] = id.split(':');
    if (index !== undefined) {
      const dir = jobDir(owner, uuid);
      const result = readJson(path.join(dir, 'job.json'))?.results?.[Number(index)];
      if (variant === 'svg') {
        if (result?.svgFilename) return { path: path.join(dir, result.svgFilename), kind: 'document', mime: 'image/svg+xml' };
        return;
      }
      if (result?.filename) return { path: path.join(dir, result.filename), kind: 'image', mime: result.mime };
      return;
    }
    const video = videoStudio.getMcpFile(owner, uuid);
    if (video) return { path: video, kind: 'video', mime: 'video/mp4' };
    const dir = path.join(uploadsDir(owner), uuid);
    const asset = readJson(path.join(dir, 'asset.json'));
    if (asset && asset.createdAt + DAY >= Date.now()) return { ...asset, path: path.join(dir, 'file') };
  }

  function fileById(owner, id, kind) {
    const asset = media(owner, id);
    if (!asset || (kind && asset.kind !== kind) || !fs.existsSync(asset.path)) {
      throw new Error('Filen finnes ikke, er utløpt eller kan ikke brukes til dette formålet.');
    }
    const size = fs.statSync(asset.path).size;
    if (size > maxUpload[asset.kind]) throw new Error('Filen overskrider størrelsesgrensen for referanser.');
    return { ...asset, size, mimetype: asset.mime, originalname: path.basename(asset.path) };
  }

  function createEntries(entries, owner, items, minutes) {
    const now = Date.now();
    for (const [id, entry] of entries) if (entry.expires < now && !entry.busy) entries.delete(id);
    if ([...entries.values()].filter(entry => entry.owner === owner).length + items.length > 40) {
      throw new Error('Du har for mange aktive lenker eller forhåndsvisninger. Vent til noen utløper.');
    }
    return items.map(data => {
      const id = entries === quotes ? randomUUID() : randomBytes(32).toString('hex');
      entries.set(id, { owner, ...data, expires: now + minutes * MINUTE });
      return id;
    });
  }

  function createEntry(entries, owner, data, minutes) {
    return createEntries(entries, owner, [data], minutes)[0];
  }

  function getGrant(token, kind) {
    const grant = grants.get(token);
    if (grant?.kind === kind && grant.expires >= Date.now()) return grant;
  }

  router.use((req, res, next) => {
    res.set({
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'private, no-store',
      'Content-Security-Policy': "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"
    });
    next();
  });

  router.get('/download/:token', (req, res) => {
    const grant = getGrant(req.params.token, 'download');
    const asset = grant && media(grant.owner, grant.assetId);
    if (!asset) return res.sendStatus(404);
    const extensions = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/svg+xml': 'svg', 'video/mp4': 'mp4' };
    res.attachment(asset.kind === 'image' ? path.basename(asset.path) :
      `studio-${grant.assetId}.${extensions[asset.mime] || 'bin'}`);
    res.type(asset.mime);
    res.sendFile(asset.path, error => { if (error && !res.headersSent) res.sendStatus(404); });
  });

  router.get('/upload/:token', (req, res) => {
    const grant = getGrant(req.params.token, 'upload');
    if (!grant) return res.sendStatus(404);
    res.type('html').send(`<!doctype html><html lang="nb"><meta charset="utf-8"><title>Last opp referanse</title>
      <h1>Last opp referanse</h1><form method="post" enctype="multipart/form-data">
      <input type="file" name="file" accept="${grant.mediaKind}/*" required aria-label="Velg referansefil">
      <button>Last opp</button></form></html>`);
  });

  router.post(['/upload/:token', '/upload-widget/:token'], (req, res) => {
    const grant = getGrant(req.params.token, 'upload');
    if (!grant || grant.busy) return res.sendStatus(404);
    const widget = req.path.startsWith('/upload-widget/');
    if (widget) {
      const origin = req.get('origin');
      if (!grant.widgetOrigin || (origin !== grant.widgetOrigin && origin !== 'null')) return res.sendStatus(403);
      res.vary('Origin');
      res.set('Access-Control-Allow-Origin', origin);
    }
    if (!req.is('multipart/form-data')) return res.sendStatus(415);
    const uploads = uploadsDir(grant.owner);
    fs.mkdirSync(uploads, { recursive: true, mode: 0o700 });
    if (fs.readdirSync(uploads).length >= 12) {
      return res.status(429).send('Du kan laste opp opptil 12 referansefiler per døgn. Prøv igjen etter at en fil har utløpt.');
    }
    grant.busy = true;
    const id = randomUUID();
    const dest = path.join(uploads, id);
    fs.mkdirSync(dest, { mode: 0o700 });
    const storage = multer.diskStorage({ destination: dest, filename: (req, file, done) => done(null, 'file') });
    multer({ storage, limits: { fileSize: maxUpload[grant.mediaKind], files: 1, fields: 0, parts: 2 } }).single('file')(req, res, async error => {
      try {
        const file = req.file;
        if (error || !file?.size || (!widget && !file.mimetype.startsWith(`${grant.mediaKind}/`))) {
          throw new Error('Velg en fil med riktig medietype og størrelse.');
        }
        let mime = file.mimetype;
        if (grant.mediaKind === 'image') {
          const { format } = await sharp(file.path, { limitInputPixels: 100_000_000 }).metadata();
          if (!['png', 'jpeg', 'webp', 'heif', 'heic'].includes(format)) throw new Error('Ugyldig bildeformat.');
          mime = ['heif', 'heic'].includes(format) ? 'image/heic' : `image/${format}`;
        }
        saveJson(path.join(dest, 'asset.json'), { kind: grant.mediaKind, mime, createdAt: Date.now() });
        grants.delete(req.params.token);
        if (widget) return res.json({ assetId: id, mime });
        res.type('html').send(`<!doctype html><html lang="nb"><meta charset="utf-8"><title>Referanse lastet opp</title>
          <h1>Referansen er lastet opp</h1><p>Kopier fil-ID-en til chatten:</p><p><code>${id}</code></p></html>`);
      } catch {
        fs.rmSync(dest, { recursive: true, force: true });
        res.status(400).send('Kunne ikke lese fila. Sjekk medietype og størrelse.');
      } finally { grant.busy = false; }
    });
  });

  router.use((req, res, next) => {
    const apiKey = req.get('x-api-key');
    const bearer = /^Bearer (\S+)$/i.exec(req.get('authorization') || '')?.[1];
    const key = apiKey || bearer || '';
    const hash = /^[a-f0-9]{64}$/.test(key) && createHash('sha256').update(key).digest('hex');
    req.studioAccount = hash && accounts.get(hash);
    if (!req.studioAccount) return res.status(401).json({ error: 'Gyldig personlig Image Studio-nøkkel kreves.' });
    next();
  });

  function imageSources(owner, ids) {
    return ids.map(id => fileById(owner, id, 'image'));
  }

  function videoSources(owner, ids) {
    return Object.fromEntries(Object.entries(ids).filter(([, id]) => id)
      .map(([kind, id]) => [kind, fileById(owner, id, kind)]));
  }

  function imageJob(owner, id) {
    const job = readJson(path.join(jobDir(owner, id), 'job.json'));
    if (!job) return;
    if (job.status === 'running' && !runningImages.has(id)) {
      return { ...job, status: 'attention', message: 'Appen ble omstartet under generering. Sjekk leverandørforbruket før du starter på nytt.' };
    }
    return job;
  }

  function publicImageJob(job) {
    return { ...job, results: job.results?.map(({ filename, mime, svgFilename, ...result }) => result) };
  }

  async function runImage(owner, id, quote, { budgetReserved = false } = {}) {
    const dir = jobDir(owner, id);
    const file = path.join(dir, 'job.json');
    const job = { id, status: 'running', createdAt: new Date().toISOString(), models: quote.models.length };
    const scratch = path.join(tempDir, id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    saveJson(file, job);
    runningImages.set(id, { models: job.models, parallel: owner === imageBatchAccount });
    try {
      fs.mkdirSync(scratch, { mode: 0o700 });
      const files = [];
      for (const source of imageSources(owner, quote.ids)) {
        const copy = { ...source, path: path.join(scratch, randomUUID()) };
        fs.copyFileSync(source.path, copy.path, fs.constants.COPYFILE_EXCL);
        files.push(copy);
      }
      const response = await generateImages(quote.body, files, { outputDirectory: dir, budgetReserved });
      job.results = await Promise.all((response.data.results || []).map(async (result, index) => {
        if (!result.image) return { model: result.model, status: result.errorCode === 'CONTENT_BLOCKED' ? 'blocked' : 'no_image' };
        const filename = path.basename(result.image);
        const { width, height, format } = await sharp(path.join(dir, filename)).metadata();
        const matches = quote.exact ? width === quote.exact.width && height === quote.exact.height :
          formatMatches(width, height, quote.body.aspectRatio);
        return { model: result.model, status: 'completed', assetId: `${id}:${index}`, settings: result.settings,
          filename, mime: `image/${format}`, width, height, formatMatches: matches,
          ...(result.svg && { svgFilename: path.basename(result.svg), svgAssetId: `${id}:${index}:svg` }) };
      }));
      job.status = job.results.some(result => result.assetId) ? 'completed' : 'failed';
      if (job.status === 'failed') job.message = response.data.error || 'Modellen returnerte ikke et bilde.';
    } catch {
      job.status = 'attention';
      job.message = 'Jobben kunne ikke fullføres. Kontroller leverandørforbruket før du prøver igjen.';
    } finally {
      runningImages.delete(id);
      fs.rmSync(scratch, { recursive: true, force: true });
      saveJson(file, job);
    }
  }

  function countImages(owner) {
    const dir = path.join(ownerDir(owner), 'images');
    if (!fs.existsSync(dir)) return 0;
    const today = new Date().toISOString().slice(0, 10);
    return fs.readdirSync(dir).reduce((count, id) => {
      const job = readJson(path.join(dir, id, 'job.json'));
      return count + (job?.createdAt.startsWith(today) ? job.models : 0);
    }, 0);
  }

  function imageBatch(owner, id) {
    const saved = readJson(batchFile(owner, id));
    if (!saved) return;
    const jobs = saved.jobs.map(({ id: childId, title }) => {
      const child = imageJob(owner, childId);
      return child ? { ...publicImageJob(child), title } : {
        id: childId, title, status: 'attention',
        message: 'Jobben ble ikke registrert. Kontroller forbruket før en ny bestilling.'
      };
    });
    let status = 'failed';
    if (jobs.some(job => job.status === 'running')) status = 'running';
    else if (jobs.every(job => job.status === 'completed')) status = 'completed';
    else if (jobs.some(job => job.status === 'completed')) status = 'partial';
    else if (jobs.some(job => job.status === 'attention')) status = 'attention';
    return { id, kind: 'image_batch', status, modelRuns: saved.modelRuns, jobs };
  }

  function checkImageCapacity(account, modelRuns) {
    const active = [...runningImages.values()];
    const parallel = account.id === imageBatchAccount;
    if (!parallel && active.filter(job => !job.parallel).length >= 2) {
      throw new Error('To enkeltjobber kjører allerede. Prøv igjen om litt.');
    }
    if ((parallel || active.some(job => job.parallel)) &&
        active.reduce((sum, job) => sum + job.models, 0) + modelRuns > MAX_BATCH_RUNS) {
      throw new Error('Det er ikke plass til hele bestillingen akkurat nå. Prøv samme ID igjen når aktive jobber er ferdige.');
    }
    if (account.imagesPerDay !== null && countImages(account.id) + modelRuns > account.imagesPerDay) {
      throw new Error('Dagskvoten for bilder er brukt opp.');
    }
  }

  function startImageBatch(account, id, quote) {
    const owner = account.id;
    checkImageCapacity(account, quote.modelRuns);
    for (const item of quote.jobs) imageSources(owner, item.ids);
    const file = batchFile(owner, id);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const budget = reserveImageRuns(quote.modelRuns);
    if (!budget.allowed) throw new Error(budget.error);
    const jobs = quote.jobs.map(item => ({ id: randomUUID(), title: item.body.imageTitle }));
    saveJson(file, { jobs, modelRuns: quote.modelRuns });
    for (const [index, job] of jobs.entries()) {
      runImage(owner, job.id, quote.jobs[index], { budgetReserved: true })
        .catch(() => console.error('Kunne ikke lagre status for MCP-bildejobb i batch.'));
    }
    return imageBatch(owner, id);
  }

  const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
  const creates = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

  function createServer(account, origin) {
    const owner = account.id;
    const batchEnabled = owner === imageBatchAccount;
    const server = new McpServer({ name: 'image-studio', version: '1.0.0' });
    registerUploadApp(server, origin, uploadApp);
    function tool(name, description, inputSchema, annotations, handler, metadata) {
      server.registerTool(name, { description, inputSchema, annotations, _meta: metadata }, async input => {
        try {
          const result = await handler(input);
          return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
        } catch (error) {
          return { isError: true, content: [{ type: 'text', text: error.code ? 'Kunne ikke behandle forespørselen.' : error.message }] };
        }
      });
    }

    tool('studio_catalogue', 'List connected models, supported options and studio limits.', {
      kind: z.enum(['image', 'video']).optional(),
      videoTask: idString.optional()
    }, readOnly, ({ kind, videoTask } = {}) => {
      const catalogue = {};
      if (kind !== 'video') catalogue.image = { models: imageCatalogue(), defaultModel: defaultImageModel, aspectRatios, imagesPerDay: account.imagesPerDay,
        ...(batchEnabled ? { maxBatchModelRuns: MAX_BATCH_RUNS, maxParallelModelRuns: MAX_BATCH_RUNS } : {}),
        logos: ['wordmark-color', 'wordmark-white', 'mark-color', 'mark-white'] };
      if (kind !== 'image') {
        const video = videoStudio.catalogue();
        if (videoTask) video.models = video.models.filter(model => model.tasks.includes(videoTask));
        catalogue.video = { ...video, personalDayUsd: account.videoUsdPerDay };
      }
      return catalogue;
    });

    tool('studio_upload_link', 'Create a one-use browser upload link, then ask the user to paste the returned asset ID here.', {
      kind: z.enum(['image', 'video', 'audio'])
    }, creates, ({ kind }) => {
      const token = createEntry(grants, owner, { kind: 'upload', mediaKind: kind }, 15);
      return { url: `${origin}/mcp/upload/${token}`, expiresInMinutes: 15, referenceRetentionHours: 24 };
    });

    tool('studio_upload_image', 'Open a file picker inside this chat so the user can upload a local reference image. If no picker appears, show url as the fallback browser upload link. Wait for the image asset ID, then use it as imageAssetIds to prepare a generation. Opening this tool does not start generation.', {}, creates, () => {
      const token = createEntry(grants, owner, {
        kind: 'upload', mediaKind: 'image', widgetOrigin: `https://${claudeWidgetDomain(origin)}`
      }, 15);
      return {
        url: `${origin}/mcp/upload/${token}`,
        uploadUrl: `${origin}/mcp/upload-widget/${token}`,
        expiresInMinutes: 15, referenceRetentionHours: 24, maxBytes: maxUpload.image
      };
    }, { ui: { resourceUri: uploadAppUri } });

    const imageInput = {
      prompt: z.string().trim().min(1).max(12000).optional(),
      preset: z.literal('restore_vintage_photo').optional(),
      models: z.array(idString).min(1).max(13).optional(),
      modelSettings: z.record(idString, z.strictObject({
        quality: idString.optional(), complexity: idString.optional(), thinkingLevel: idString.optional()
      })).optional(),
      aspectRatio: z.enum(aspectRatios).optional(),
      resolution: z.enum(['1K', '2K', '4K', '8K']).optional(),
      outputFormat: z.enum(['standard', 'transparent-png', 'layered-svg']).optional(),
      exact: z.object({ width: z.number().int().positive(), height: z.number().int().positive() }).optional(),
      imageAssetIds: z.array(assetId).max(14).optional(),
      brandGuidelines: z.boolean().optional(),
      logo: idString.optional(),
      title: z.string().max(160).optional(),
      keywords: z.string().max(1000).optional(),
      googleSearch: z.boolean().optional()
    };

    function prepareImage({ models, exact, imageAssetIds = [], brandGuidelines, logo, title, keywords, googleSearch, preset, ...body }) {
      if (preset) {
        if (!imageAssetIds.length) throw new Error('Last opp originalfotoet for å bruke restaureringsvalget.');
        body.prompt ||= RESTORE_VINTAGE_PHOTO_PROMPT;
        body.aspectRatio ||= '3:2';
        body.resolution ||= '4K';
      }
      if (!body.prompt || !body.aspectRatio) throw new Error('Oppgi motiv og ønsket sideforhold.');
      models = [...new Set(models || [defaultImageModel])];
      const available = imageCatalogue({ includeUnlisted: true });
      const chosen = models.map(id => available.find(model => model.id === id && model.connected));
      if (chosen.some(model => !model)) throw new Error('Velg gyldige modell-ID-er med leverandørtilgang.');
      if (exact) {
        if (chosen.length !== 1 || !chosen[0].supportsExactSize) throw new Error('Velg én modell som støtter eksakt pikselstørrelse.');
        if (!formatMatches(exact.width, exact.height, body.aspectRatio)) throw new Error('Pikselstørrelsen passer ikke valgt sideforhold.');
        Object.assign(body, chosen[0].provider === 'bfl'
          ? { bflSizeMode: 'exact', bflWidth: exact.width, bflHeight: exact.height }
          : { openaiSizeMode: 'exact', openaiWidth: exact.width, openaiHeight: exact.height });
      }
      Object.assign(body, { models, useIntuvioBrandGuidelines: String(Boolean(brandGuidelines)),
        useIntuvioLogo: String(Boolean(logo)), intuvioLogo: logo, imageTitle: title, imageKeywords: keywords,
        useGoogleSearch: String(Boolean(googleSearch)) });
      const { resolution, formats, modelSettings } = validateImageRequest(body, imageSources(owner, imageAssetIds), { describeFormats: true });
      for (const format of formats) {
        if ((format.aspectRatio && format.aspectRatio !== body.aspectRatio) ||
            (format.resolution && format.resolution !== resolution) ||
            formatMatches(format.width, format.height, body.aspectRatio) === false) {
          throw new Error(`${format.model} kan ikke levere ${body.aspectRatio} / ${resolution} med de valgte innstillingene. Velg en annen modell eller et annet format.`);
        }
      }
      const quote = { kind: 'image', body, exact, models, ids: imageAssetIds };
      const outputFormat = body.outputFormat || 'standard';
      const bananaOutputUsd = chosen.length === 1 && chosen[0].id === 'gemini-nano-banana-3' && outputFormat !== 'layered-svg'
        ? { '1K': 0.0336, '2K': 0.0504, '4K': 0.113, '8K': 0.3402 }[resolution] : null;
      const note = outputFormat === 'layered-svg'
        ? 'Google fakturerer per generert rasterlag. Samlet pris avhenger av antall lag, input og resonnering.'
        : 'Eventuelt prisanslag gjelder bildeoutput. Input, resonnering og AI-navngivning avregnes separat.';
      return { quote, summary: { models, modelRuns: models.length, aspectRatio: body.aspectRatio, resolution, outputFormat, exact, formats, modelSettings,
        priceUsd: bananaOutputUsd, note } };
    }

    tool('studio_prepare_image', 'Validate image settings and prepare a job without calling providers. Show the user the format and number of model runs before asking to start.', imageInput, creates, input => {
      const { quote, summary } = prepareImage(input);
      const id = createEntry(quotes, owner, quote, 20);
      return { id, ...summary };
    });

    if (batchEnabled) {
      tool('studio_prepare_image_batch', 'Prepare several distinct design images in one request. Use defaults for the shared model and format, and one item per image. A batch can run up to 20 model invocations in parallel. Show the total model runs and price estimate when available, then ask the user once before calling studio_start with the batch ID. Poll studio_status for per-image results.', {
        defaults: z.strictObject(imageInput).optional(),
        items: z.array(z.strictObject(imageInput)).min(1).max(MAX_BATCH_RUNS)
      }, creates, ({ defaults, items }) => {
        const prepared = items.map((item, index) => {
          try { return prepareImage({ ...defaults, ...item }); }
          catch (error) { throw new Error(`Bilde ${index + 1}: ${error.message}`); }
        });
        const modelRuns = prepared.reduce((sum, item) => sum + item.summary.modelRuns, 0);
        if (modelRuns > MAX_BATCH_RUNS) {
          throw new Error('En bestilling kan ha opptil 20 modellkjøringer totalt. Hver valgt modell per motiv teller som én kjøring.');
        }
        const havePrices = prepared.every(item => typeof item.summary.priceUsd === 'number');
        const priceUsd = havePrices ? Number(prepared.reduce((sum, item) => sum + item.summary.priceUsd, 0).toFixed(4)) : null;
        const id = createEntry(quotes, owner, { kind: 'image_batch', modelRuns, jobs: prepared.map(item => item.quote) }, 20);
        return { id, kind: 'image_batch', modelRuns, priceUsd,
          items: prepared.map((item, index) => ({ index: index + 1, title: item.quote.body.imageTitle, ...item.summary })),
          note: havePrices ? 'Summen gjelder bildeoutput. Input, resonnering og AI-navngivning avregnes separat.'
            : 'Samlet pris er ikke tilgjengelig for alle modellvalg. Vis antall modellkjøringer og eventuelle delanslag.' };
      });
    }

    tool('studio_prepare_video', 'Validate video settings and reference files and return a USD estimate without starting generation. Show the estimate and ask the user to confirm.', {
      task: idString, model: idString, aspectRatio: idString, resolution: idString.optional(),
      duration: z.number().positive().optional(), prompt: z.string().max(12000).optional(), audio: z.boolean(),
      imageAssetId: assetId.optional(), videoAssetId: assetId.optional(), audioAssetId: assetId.optional(),
      trimToSpeech: z.boolean().optional()
    }, creates, async ({ imageAssetId, videoAssetId, audioAssetId, audio, trimToSpeech, ...body }) => {
      const model = videoStudio.catalogue().models.find(item => item.id === body.model && item.connected);
      if (!model) throw new Error('Velg en tilkoblet videomodell fra katalogen.');
      const ids = { image: imageAssetId, video: videoAssetId, audio: audioAssetId };
      const durationChoices = modelDurations(model, body.resolution || model.defaultResolution || '720p');
      const defaultDuration = durationChoices.includes(model.defaultDuration || 5) ? model.defaultDuration || 5 : durationChoices[0];
      Object.assign(body, { duration: body.duration ?? defaultDuration, prompt: body.prompt || '',
        audio: String(audio), trimToSpeech: String(Boolean(trimToSpeech)) });
      const estimate = await videoStudio.mcpVideo(body, videoSources(owner, ids));
      const id = createEntry(quotes, owner, { kind: 'video', body, ids, reserved: estimate.reserved }, 20);
      return { id, ...estimate, requestedAspectRatio: body.aspectRatio };
    });

    function status(id) {
      const image = imageJob(owner, id);
      if (image) return publicImageJob(image);
      const batch = imageBatch(owner, id);
      if (batch) return batch;
      const video = videoStudio.getMcpJob(owner, id);
      if (video) {
        const { width, height } = video.dimensions || {};
        const ratio = video.requestedAspectRatio || video.aspectRatio;
        return { ...video, ...(video.status === 'completed' ? { assetId: id, formatMatches: formatMatches(width, height, ratio) } : {}) };
      }
    }

    tool('studio_start', 'Start a prepared paid generation only after the user explicitly confirms the displayed options/cost. Reuse the same ID after a timeout. Poll studio_status to retrieve the result.', {
      id: jobId, confirmed: z.literal(true)
    }, { ...creates, idempotentHint: true, openWorldHint: true }, async ({ id }) => {
      const existing = status(id);
      if (existing) return existing;
      const quote = quotes.get(id);
      if (!quote || quote.owner !== owner || quote.expires < Date.now()) throw new Error('Forhåndsvisningen finnes ikke eller har utløpt.');
      if (quote.kind === 'image_batch') return startImageBatch(account, id, quote);
      if (quote.kind === 'image') {
        checkImageCapacity(account, quote.models.length);
        runImage(owner, id, quote).catch(() => console.error('Kunne ikke lagre status for MCP-bildejobb.'));
        return status(id) || { id, status: 'attention', message: 'Kunne ikke lagre jobben. Ingen modell ble startet.' };
      }
      if (videoStarts.has(id)) return { id, status: 'preparing' };
      videoStarts.add(id);
      try {
        return await videoStudio.mcpVideo(quote.body, videoSources(owner, quote.ids), { owner, id, ownerLimit: account.videoUsdPerDay, maxReserved: quote.reserved });
      } finally { videoStarts.delete(id); }
    });

    tool('studio_status', 'Get your own generation status, measured output dimensions and reusable asset IDs.', {
      id: jobId
    }, readOnly, ({ id }) => {
      const job = status(id);
      if (job) return job;
      const quote = quotes.get(id);
      if (quote?.owner === owner && quote.expires >= Date.now()) {
        return { id, status: videoStarts.has(id) ? 'preparing' : 'awaiting_confirmation' };
      }
      throw new Error('Jobben finnes ikke.');
    });

    tool('studio_download_link', 'Create 10-minute browser download links for generated images or videos. For a single result use assetId. Image batch users can pass up to 20 assetIds in one call. Anyone with a link can download until expiry.', {
      assetId: assetId.optional(),
      assetIds: z.array(assetId).min(1).max(MAX_BATCH_RUNS).optional()
    }, creates, ({ assetId: id, assetIds: ids }) => {
      if (Boolean(id) === Boolean(ids)) throw new Error('Oppgi enten assetId eller assetIds.');
      if (ids && !batchEnabled) throw new Error('Oppgi én fil-ID med assetId.');
      const requested = ids ? [...new Set(ids)] : [id];
      for (const assetId of requested) {
        const asset = media(owner, assetId);
        if (!asset || asset.createdAt || !fs.existsSync(asset.path)) throw new Error('Generert fil finnes ikke.');
      }
      const tokens = createEntries(grants, owner, requested.map(assetId => ({ kind: 'download', assetId })), 10);
      const links = tokens.map((token, index) => ({ assetId: requested[index], url: `${origin}/mcp/download/${token}` }));
      return ids ? { links, expiresInMinutes: 10 } : { url: links[0].url, expiresInMinutes: 10 };
    });

    return server;
  }

  router.post('/', async (req, res) => {
    const origin = baseUrl?.origin || `http://localhost:${req.socket.localPort}`;
    const server = createServer(req.studioAccount, origin);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { server.close().catch(() => {}); });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch {
      if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Image Studio MCP error' }, id: null });
    }
  });
  router.all('/', (req, res) => res.set('Allow', 'POST').sendStatus(405));
  return { router, close: () => clearInterval(timer) };
}

module.exports = { createStudioMcp };
