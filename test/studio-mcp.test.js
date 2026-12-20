const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const http = require('node:http');
const sharp = require('sharp');
const { setTimeout: sleep } = require('node:timers/promises');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { createVideoStudio } = require('../video-studio');
const { createStudioMcp } = require('../studio-mcp');

const alice = randomBytes(32).toString('hex');
const bob = randomBytes(32).toString('hex');
const accounts = JSON.stringify([
  { id: 'alice', key: alice, imagesPerDay: 1 },
  { id: 'bob', key: bob, imagesPerDay: null, videoUsdPerDay: 0 }
].map(({ key, ...account }) => ({ ...account, sha256: createHash('sha256').update(key).digest('hex') })));

async function listen(t, handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

function temporaryDirectory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-studio-mcp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function connect(t, base, headers) {
  const client = new Client({ name: 'studio-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers } });
  await client.connect(transport);
  t.after(() => client.close());
  const call = (name, args = {}) => client.callTool({ name: `studio_${name}`, arguments: args });
  return Object.assign(call, { listTools: () => client.listTools(), readResource: uri => client.readResource({ uri }) });
}

async function waitForCompletion(call, id) {
  for (let i = 0; i < 80; i++) {
    const { structuredContent: job } = await call('status', { id });
    if (job?.status === 'completed') return job;
    assert.ok(!['attention', 'failed'].includes(job?.status), JSON.stringify(job));
    await sleep(25);
  }
  assert.fail('Job did not complete');
}

test('real image route runs through authenticated MCP with isolated files, quotes and retries', async t => {
  const png = await sharp({ create: { width: 1024, height: 1024, channels: 3, background: 'purple' } }).png().toBuffer();
  let paidCalls = 0;
  let batchCalls = 0;
  let individualCalls = 0;
  let releaseBatch;
  const batchGate = new Promise(resolve => { releaseBatch = resolve; });
  t.after(releaseBatch);
  let releaseIndividuals;
  const individualGate = new Promise(resolve => { releaseIndividuals = resolve; });
  t.after(releaseIndividuals);
  const upstream = await listen(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    res.setHeader('content-type', 'application/json');
    if (req.url === '/images/generations') {
      const { prompt } = JSON.parse(body);
      if (prompt.startsWith('Enkeltmotiv')) {
        individualCalls++;
        await individualGate;
      } else {
        assert.match(prompt, /Batchmotiv/);
        batchCalls++;
        await batchGate;
      }
      return res.end(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }));
    }
    if (req.url === '/images/edits') {
      paidCalls++;
      assert.match(body, /Intuvio Brand Guidelines/);
      assert.match(body, /1024x1024/);
      return res.end(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }));
    }
    if (req.url === '/v1beta/interactions') {
      assert.equal(JSON.parse(body).generation_config.image_config.task, 'svg_layering');
      return res.end(JSON.stringify({ steps: [{ type: 'model_output', content: [
        { type: 'image', mime_type: 'image/png', data: png.toString('base64') },
        { type: 'image', mime_type: 'image/svg+xml', data: Buffer.from('<svg/>').toString('base64') }
      ] }] }));
    }
    assert.match(req.url, /:generateContent/);
    res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({
      title: 'Lilla kvadrat', description: 'Et lilla kvadrat.', keywords: ['lilla']
    }) }] } }] }));
  });

  Object.assign(process.env, {
    BASIC_AUTH_USERNAME: 'studio', BASIC_AUTH_PASSWORD: 'example',
    STUDIO_DATA_DIR: temporaryDirectory(t), MCP_ACCOUNTS_JSON: accounts, MCP_PUBLIC_URL: '',
    MCP_IMAGE_BATCH_ACCOUNT_ID: 'bob', GENERATE_MAX_PER_HOUR: '25',
    GOOGLE_API_KEY: 'mock', OPENAI_API_KEY: 'mock',
    OPENAI_API_BASE_URL: upstream, GOOGLE_API_BASE_URL: upstream
  });
  const app = require('../server');
  t.after(() => { app.locals.videoStudio.close(); app.locals.studioMcp.close(); });
  const base = await listen(t, app);
  assert.equal((await fetch(`${base}/mcp`)).status, 401);
  assert.equal((await fetch(`${base}/mcp`, { headers: { 'x-api-key': 'wrong' } })).status, 401);
  assert.equal((await fetch(`${base}/api/video/jobs`, { headers: { 'x-api-key': alice } })).status, 401);

  const call = await connect(t, base, { 'x-api-key': alice });
  const other = await connect(t, base, { Authorization: `Bearer ${bob}` });
  const { image: catalogue } = (await call('catalogue', { kind: 'image' })).structuredContent;
  assert.ok(catalogue.models.some(model => model.connected));
  assert.equal(catalogue.imagesPerDay, 1);
  const batchCatalogue = (await other('catalogue', { kind: 'image' })).structuredContent.image;
  assert.equal(batchCatalogue.imagesPerDay, null);
  assert.equal(batchCatalogue.maxBatchModelRuns, 20);
  assert.equal(batchCatalogue.maxParallelModelRuns, 20);
  assert.equal(catalogue.maxBatchModelRuns, undefined);
  assert.equal(catalogue.defaultModel, 'gpt-image-2.5-sunburst');
  const legacyGemini = ['gemini-3.1-flash-image', 'gemini-3.1-flash-lite-image', 'gemini-3-pro-image'];
  assert.deepEqual(catalogue.models.filter(model => model.provider === 'google').map(model => model.id), ['gemini-nano-banana-3']);
  const legacyQuote = (await call('prepare_image', {
    prompt: 'Lilla kvadrat', aspectRatio: '1:1', resolution: '1K', models: legacyGemini
  })).structuredContent;
  assert.deepEqual(legacyQuote.models, legacyGemini);
  const defaultQuote = (await call('prepare_image', { prompt: 'Lilla kvadrat', aspectRatio: '1:1' })).structuredContent;
  assert.deepEqual(defaultQuote.models, ['gpt-image-2.5-sunburst']);
  const sunburst = 'gpt-image-2.6-sunburst';
  const fluxModes = ['flux-3.1-image-fast', 'flux-3.1-image-quality'];
  assert.deepEqual(catalogue.models.filter(model => fluxModes.includes(model.id)).map(model => model.mode), ['fast', 'quality']);
  assert.ok(catalogue.models.find(model => model.id === sunburst).settings.quality.includes('max'));
  const comparisonSettings = { [sunburst]: { quality: 'max', complexity: 'low' } };
  const configuredQuote = (await call('prepare_image', {
    prompt: 'Lilla kvadrat', aspectRatio: '1:1', models: [sunburst, ...fluxModes], modelSettings: comparisonSettings
  })).structuredContent;
  assert.equal(configuredQuote.modelRuns, 3);
  assert.deepEqual(configuredQuote.modelSettings[sunburst], comparisonSettings[sunburst]);
  const upload = (await call('upload_link', { kind: 'image' })).structuredContent;
  const uploadPath = new URL(upload.url).pathname;
  const form = new FormData();
  form.set('file', new Blob([png], { type: 'image/png' }), 'reference.png');
  const uploaded = await fetch(base + uploadPath, { method: 'POST', body: form, headers: { Origin: base } });
  assert.equal(uploaded.status, 200);
  const assetId = (await uploaded.text()).match(/<code>([^<]+)<\/code>/)[1];
  assert.equal((await fetch(base + uploadPath)).status, 404);

  const { tools } = await other.listTools();
  const widgetTool = tools.find(item => item.name === 'studio_upload_image');
  const widget = (await other.readResource(widgetTool._meta.ui.resourceUri)).contents[0];
  assert.equal(widget.mimeType, 'text/html;profile=mcp-app');
  assert.match(widget.text, /type="file"/);
  assert.match(widget.text, /updateModelContext/);
  const { structuredContent: widgetUpload } = await other('upload_image');
  const widgetPath = new URL(widgetUpload.uploadUrl).pathname;
  assert.deepEqual(widget._meta.ui.csp.connectDomains, [new URL(widgetUpload.url).origin]);
  const widgetOrigin = `https://${widget._meta.ui.domain}`;
  const makeUpload = (bytes, mime = 'image/png') => {
    const data = new FormData();
    data.set('file', new Blob([bytes], { type: mime }), 'widget-reference.png');
    return data;
  };
  const crossSite = await fetch(base + widgetPath, {
    method: 'POST', headers: { Origin: 'https://wrong.example', 'Sec-Fetch-Site': 'cross-site' }, body: makeUpload(png)
  });
  assert.equal(crossSite.status, 403);
  const invalid = await fetch(base + widgetPath, {
    method: 'POST', headers: { Origin: widgetOrigin, 'Sec-Fetch-Site': 'cross-site' }, body: makeUpload('not an image')
  });
  assert.equal(invalid.status, 400);
  const widgetResponse = await fetch(base + widgetPath, {
    method: 'POST', headers: { Origin: widgetOrigin, 'Sec-Fetch-Site': 'cross-site' },
    body: makeUpload(png, 'application/octet-stream')
  });
  assert.equal(widgetResponse.status, 200);
  assert.equal(widgetResponse.headers.get('access-control-allow-origin'), widgetOrigin);
  const { assetId: widgetId, mime } = await widgetResponse.json();
  assert.equal(mime, 'image/png');
  assert.equal((await fetch(base + widgetPath, {
    method: 'POST', headers: { Origin: widgetOrigin, 'Sec-Fetch-Site': 'cross-site' }, body: makeUpload(png)
  })).status, 404);
  const widgetOptions = { prompt: 'Bruk referansen', aspectRatio: '1:1', imageAssetIds: [widgetId] };
  assert.ok((await other('prepare_image', widgetOptions)).structuredContent?.id);
  assert.equal((await call('prepare_image', widgetOptions)).isError, true);


  const options = {
    prompt: 'Et lilla kvadrat', aspectRatio: '1:1', models: ['gpt-image-2.5-sunburst'],
    exact: { width: 1024, height: 1024 }, brandGuidelines: true, imageAssetIds: [assetId]
  };
  assert.equal((await other('prepare_image', options)).isError, true);
  const { id } = (await call('prepare_image', options)).structuredContent;
  assert.equal(paidCalls, 0);
  assert.equal((await other('start', { id, confirmed: true })).isError, true);
  assert.equal((await call('start', { id, confirmed: false })).isError, true);
  const starts = await Promise.all([call('start', { id, confirmed: true }), call('start', { id, confirmed: true })]);
  assert.ok(starts.every(result => result.structuredContent.id === id));
  const finished = await waitForCompletion(call, id);
  assert.equal(paidCalls, 1);
  const [result] = finished.results;
  assert.equal(result.formatMatches, true);
  assert.equal(result.width, 1024);
  assert.equal(result.filename, undefined);
  assert.equal((await other('status', { id })).isError, true);
  assert.equal((await other('download_link', { assetId: result.assetId })).isError, true);
  const { url } = (await call('download_link', { assetId: result.assetId })).structuredContent;
  const download = await fetch(base + new URL(url).pathname);
  assert.equal(download.status, 200);
  assert.match(download.headers.get('content-type'), /image\/png/);
  assert.equal((await sharp(Buffer.from(await download.arrayBuffer())).metadata()).height, 1024);
  const second = (await call('prepare_image', options)).structuredContent;
  assert.equal((await call('start', { id: second.id, confirmed: true })).isError, true);
  assert.equal(paidCalls, 1);

  const banana = { prompt: 'Redigerbar plakat', aspectRatio: '1:1', models: ['gemini-nano-banana-3'] };
  const large = (await other('prepare_image', { ...banana, resolution: '8K' })).structuredContent;
  assert.equal(large.priceUsd, 0.3402);
  const layered = (await other('prepare_image', { ...banana, outputFormat: 'layered-svg' })).structuredContent;
  assert.equal(layered.outputFormat, 'layered-svg');
  await other('start', { id: layered.id, confirmed: true });
  const [layeredResult] = (await waitForCompletion(other, layered.id)).results;
  assert.ok(layeredResult.assetId);
  assert.ok(layeredResult.svgAssetId);
  assert.equal((await call('download_link', { assetId: layeredResult.svgAssetId })).isError, true);
  const svgLink = (await other('download_link', { assetId: layeredResult.svgAssetId })).structuredContent;
  const svg = await fetch(base + new URL(svgLink.url).pathname);
  assert.match(svg.headers.get('content-type'), /image\/svg\+xml/);
  assert.match(svg.headers.get('content-disposition'), /^attachment/);
  assert.equal(await svg.text(), '<svg/>');

  const defaults = { models: ['gpt-image-2.5-sunburst'], aspectRatio: '1:1' };
  const individualQuotes = await Promise.all([1, 2, 3].map(number =>
    other('prepare_image', { ...defaults, prompt: `Enkeltmotiv ${number}` })));
  const individualIds = individualQuotes.map(quote => quote.structuredContent.id);
  try {
    const individualStarts = await Promise.all(individualIds.map(id => other('start', { id, confirmed: true })));
    assert.ok(individualStarts.every(result => result.structuredContent.status === 'running'));
    for (let i = 0; individualCalls < 3 && i < 100; i++) await sleep(25);
    assert.equal(individualCalls, 3);
  } finally {
    releaseIndividuals();
  }
  await Promise.all(individualIds.map(id => waitForCompletion(other, id)));

  const items = Array.from({ length: 20 }, (_, i) => ({ prompt: `Batchmotiv ${i + 1}`, title: `Motiv ${i + 1}` }));
  assert.equal((await call('prepare_image_batch', { defaults, items })).isError, true);
  assert.equal((await other('prepare_image_batch', { defaults, items: [...items, items[0]] })).isError, true);
  const twoModels = { ...defaults, models: [...defaults.models, sunburst] };
  assert.equal((await other('prepare_image_batch', { defaults: twoModels, items: items.slice(0, 11) })).isError, true);

  const { id: batchId, modelRuns } = (await other('prepare_image_batch', { defaults, items })).structuredContent;
  assert.equal(modelRuns, 20);
  assert.equal(batchCalls, 0);
  assert.equal((await other('start', { id: batchId, confirmed: false })).isError, true);
  assert.equal((await call('start', { id: batchId, confirmed: true })).isError, true);
  const batchStarts = await Promise.all([
    other('start', { id: batchId, confirmed: true }),
    other('start', { id: batchId, confirmed: true })
  ]);
  assert.ok(batchStarts.every(result => result.structuredContent.jobs.length === 20));
  try {
    for (let i = 0; batchCalls < 20 && i < 100; i++) await sleep(25);
    assert.equal(batchCalls, 20);
    const running = (await other('status', { id: batchId })).structuredContent;
    assert.equal(running.status, 'running');
    assert.ok(running.jobs.every(job => job.status === 'running'));
    const competing = (await other('prepare_image_batch', { defaults, items: [items[0]] })).structuredContent;
    const busy = await other('start', { id: competing.id, confirmed: true });
    assert.equal(busy.isError, true);
    assert.match(busy.content[0].text, /plass til hele bestillingen/);
    assert.equal((await call('status', { id: batchId })).isError, true);
  } finally {
    releaseBatch();
  }
  const batch = await waitForCompletion(other, batchId);
  assert.deepEqual(batch.jobs.map(job => job.title), items.map(item => item.title));
  const ids = batch.jobs.map(job => job.results[0].assetId);
  const links = await other('download_link', { assetIds: ids });
  assert.deepEqual(links.structuredContent.links.map(link => link.assetId), ids);
  assert.equal((await call('download_link', { assetId: ids[0] })).isError, true);
  const overflow = (await other('prepare_image_batch', { defaults, items: [items[0]] })).structuredContent;
  const rejected = await other('start', { id: overflow.id, confirmed: true });
  assert.equal(rejected.isError, true);
  assert.match(rejected.content[0].text, /Timekvoten/);
  assert.equal(batchCalls, 20);

});

test('video MCP uses the existing quote, shared ledger, private results and per-person budget', async t => {
  const directory = temporaryDirectory(t);
  const readEnv = key => ({ MCP_ACCOUNTS_JSON: accounts, XAI_API_KEY: 'fake' })[key] || '';
  let calls = 0;
  const videoStudio = createVideoStudio({ readEnv, directory: path.join(directory, 'video'), providers: {
    submit: async () => {
      calls++;
      return { bytes: fs.readFileSync(path.join(__dirname, 'fixtures', 'video.mp4')) };
    }
  } });
  const mcp = createStudioMcp({ readEnv, videoStudio, directory: path.join(directory, 'mcp') });
  t.after(() => { mcp.close(); videoStudio.close(); });
  const app = express();
  app.use(express.json());
  app.use('/mcp', mcp.router);
  app.use('/api/video', videoStudio.router);
  const base = await listen(t, app);
  const call = await connect(t, base, { 'x-api-key': alice });
  const other = await connect(t, base, { 'x-api-key': bob });
  const options = { task: 'text', model: 'grok-imagine-video-1.5-lite', prompt: 'Soloppgang', duration: 5,
    aspectRatio: '9:16', audio: true };
  const quote = (await call('prepare_video', options)).structuredContent;
  assert.ok(quote.reserved > quote.estimate);
  assert.equal(quote.requestedAspectRatio, '9:16');
  assert.equal(calls, 0);
  const tooExpensive = (await other('prepare_video', options)).structuredContent;
  assert.equal((await other('start', { id: tooExpensive.id, confirmed: true })).isError, true);
  assert.equal((await call('start', { id: quote.id, confirmed: true })).structuredContent.id, quote.id);
  const job = await waitForCompletion(call, quote.id);
  assert.equal(job.assetId, quote.id);
  assert.ok(job.dimensions.width > 0);
  assert.equal(job.requestedAspectRatio, '9:16');
  await call('start', { id: quote.id, confirmed: true });
  assert.equal(calls, 1);
  assert.deepEqual((await (await fetch(`${base}/api/video/jobs`)).json()).jobs, []);
  assert.equal((await fetch(`${base}/api/video/jobs/${job.id}/file`)).status, 404);
  const { url } = (await call('download_link', { assetId: job.assetId })).structuredContent;
  const download = await fetch(base + new URL(url).pathname, { headers: { Range: 'bytes=0-31' } });
  assert.equal(download.status, 206);
  assert.equal((await download.arrayBuffer()).byteLength, 32);
});
