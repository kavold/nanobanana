const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const sharp = require('sharp');

const ONE_PIXEL_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWP4//8/AAX+Av5Y8msOAAAAAElFTkSuQmCC';

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
}

function close(server) {
  return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

test('image generation uses selected model capabilities and reports provider failures', async (t) => {
  const upstreamRequests = [];
  const descriptionRequests = [];
  const adviceRequests = [];
  let geminiFailure;
  let openaiBlocked = false;
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><text y="12">Editable</text></svg>';
  const alphaPng = (await sharp({ create: { width: 16, height: 16, channels: 4, background: '#ff000080' } }).png().toBuffer()).toString('base64');
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const requestBody = Buffer.concat(chunks).toString();
    const recordedRequest = {
      path: req.url,
      body: requestBody && (req.headers['content-type'] || '').includes('application/json') ? JSON.parse(requestBody) : requestBody
    };
    if (req.url.includes('/gemini-3.1-flash-lite:generateContent')) {
      if (recordedRequest.body.generationConfig.responseJsonSchema.properties.suggestions) {
        const brief = JSON.parse(recordedRequest.body.contents[0].parts[0].text);
        adviceRequests.push(brief);
        const suggestions = brief.outputFormat === 'layered-svg'
          ? [{ model: 'gemini-nano-banana-3', reason: 'Modellen støtter lagdelt SVG. Den passer til logoen.', settings: { thinkingLevel: 'high' } }]
          : [
              { model: 'gpt-image-2.6-sunburst', reason: 'Sunburst passer til tydelig typografi. Høy kvalitet gir mer detalj.', settings: { quality: 'high', complexity: 'medium', missingKey: 'ignored' } },
              { model: 'flux-3.1-image-fast', reason: 'Fast gir et raskt alternativ. Sammenlign bokstavformer og ventetid.', settings: {} }
            ];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({
          resolution: brief.resolution, outputFormat: brief.outputFormat, suggestions
        }) }] } }] }));
      }
      descriptionRequests.push(recordedRequest);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({
        title: 'Webinar om markedsplan',
        description: 'Webinarannonse med tekst om markedsplan.',
        keywords: ['webinar', 'markedsplan']
      }) }] } }] }));
      return;
    }
    upstreamRequests.push(recordedRequest);
    if (req.url === '/v1beta/interactions') {
      assert.equal(req.headers['api-revision'], '2026-05-20');
      const content = [{ type: 'image', mime_type: 'image/png', data: alphaPng }];
      if (recordedRequest.body.generation_config?.image_config?.task === 'svg_layering') {
        content.push({ type: 'image', mime_type: 'image/svg+xml', data: Buffer.from(svg).toString('base64') });
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ steps: [{ type: 'model_output', content }] }));
      return;
    }
    if (geminiFailure && req.url.includes(':generateContent')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(geminiFailure));
      return;
    }
    if (openaiBlocked && req.url === '/images/edits') {
      res.writeHead(400, { 'Content-Type': 'application/json', 'X-Request-Id': 'req_image_test' });
      res.end(JSON.stringify({ error: { code: 'moderation_blocked', message: 'Rejected' } }));
      return;
    }
    if (req.url === '/sample') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(Buffer.from(ONE_PIXEL_PNG, 'base64'));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    const serverBase = `http://${req.headers.host}`;
    const responseBody = ['/flux-2-max', '/flux-3.1-image'].includes(req.url)
      ? { polling_url: `${serverBase}/poll` }
      : req.url === '/poll'
        ? { status: 'Ready', result: { sample: `${serverBase}/sample` } }
        : req.url.includes(':generateContent')
          ? { candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: ONE_PIXEL_PNG } }] } }] }
          : { data: [{ b64_json: ONE_PIXEL_PNG }] };
    res.end(JSON.stringify(responseBody));
  });
  await listen(upstream);
  t.after(() => close(upstream));

  process.env.BASIC_AUTH_USERNAME = 'test-user';
  process.env.BASIC_AUTH_PASSWORD = 'test-password';
  process.env.GOOGLE_API_KEY = 'test-key';
  process.env.OPENAI_API_KEY = 'test-key';
  process.env.OPENAI_API_BASE_URL = `http://127.0.0.1:${upstream.address().port}`;
  process.env.GOOGLE_API_BASE_URL = `http://127.0.0.1:${upstream.address().port}`;
  process.env.XAI_API_KEY = 'test-key';
  process.env.XAI_API_BASE_URL = `http://127.0.0.1:${upstream.address().port}`;
  process.env.BFL_API_KEY = 'test-key';
  process.env.BFL_API_BASE_URL = `http://127.0.0.1:${upstream.address().port}`;
  process.env.STUDIO_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'image-studio-exports-'));
  t.after(() => fs.rmSync(process.env.STUDIO_DATA_DIR, { recursive: true, force: true }));
  const app = require('../server');
  const server = http.createServer(app);
  await listen(server);
  t.after(() => close(server));
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${base}/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'username=test-user&password=test-password'
  });
  assert.equal(login.status, 302);
  const cookie = login.headers.get('set-cookie').split(';')[0];

  async function generate(fields, withReferenceImage = false) {
    const form = new FormData();
    form.set('prompt', 'A test image');
    form.set('imageTitle', 'Høstkampanje kundemøte');
    form.set('imageKeywords', 'kundedata, høst');
    for (const [key, value] of Object.entries(fields)) {
      if (Array.isArray(value)) {
        for (const item of value) form.append(key, item);
      } else {
        form.set(key, value);
      }
    }
    const imageCount = withReferenceImage === true ? 1 : Number(withReferenceImage) || 0;
    for (let index = 0; index < imageCount; index++) {
      form.append('images', new Blob([Buffer.from(ONE_PIXEL_PNG, 'base64')], { type: 'image/png' }), `reference-${index}.png`);
    }
    const response = await fetch(`${base}/generate`, { method: 'POST', headers: { Cookie: cookie }, body: form });
    const data = await response.json();
    if (data.image) {
      t.after(() => fs.rmSync(path.join(__dirname, '..', 'public', data.image.replace(/^\//, '')), { force: true }));
      assert.match(data.image, fields.imageTitle === '' ? /^\/generated\/webinar-om-markedsplan_/ : /^\/generated\/hostkampanje-kundemote_/);
      const downloaded = await fetch(`${base}${data.image}`, { headers: { Cookie: cookie } });
      assert.equal(downloaded.status, 200);
      const metadata = await sharp(Buffer.from(await downloaded.arrayBuffer())).metadata();
      assert.equal(metadata.format, 'png');
      assert.ok(metadata.xmp.toString().includes(fields.imageTitle === '' ? 'Webinar om markedsplan' : 'Høstkampanje kundemøte'));
      assert.ok(metadata.xmp.toString().includes('<rdf:li>kundedata</rdf:li>'));
      assert.ok(metadata.xmp.toString().includes('Webinarannonse med tekst om markedsplan.'));
      assert.ok(!metadata.xmp.toString().includes('A test image'));
      assert.equal(data.results[0].metadataWarning, null);

    }
    return { response, data };
  }

  const defaultResult = await generate({});
  assert.equal(defaultResult.response.status, 200);
  assert.equal(defaultResult.data.results[0].model, 'gpt-image-2.5-sunburst');
  assert.equal(upstreamRequests[0].path, '/images/generations');
  assert.equal(upstreamRequests[0].body.model, 'gpt-image-2.5-sunburst');
  assert.match(upstreamRequests[0].body.prompt, /^A test image\n\nDo not add an Intuvio logo/);

  const exactResult = await generate({
    models: 'gpt-image-2.5-flare',
    openaiSizeMode: 'exact',
    openaiWidth: '1536',
    openaiHeight: '1024'
  });
  assert.equal(exactResult.response.status, 200);
  assert.equal(upstreamRequests[1].body.model, 'gpt-image-2.5-flare');
  assert.equal(upstreamRequests[1].body.size, '1536x1024');

  const editResult = await generate({ models: 'gpt-image-2.5-sunburst' }, true);
  assert.equal(editResult.response.status, 200);
  assert.equal(upstreamRequests[2].path, '/images/edits');
  assert.match(upstreamRequests[2].body, /gpt-image-2\.5-sunburst/);

  const beforeLite = upstreamRequests.length;
  const liteResult = await generate({ models: 'gemini-3.1-flash-lite-image', resolution: '2K' });
  assert.equal(liteResult.response.status, 400);
  assert.match(liteResult.data.error, /bare 1K/);
  assert.equal(upstreamRequests.length, beforeLite);

  const validLite = await generate({ models: 'gemini-3.1-flash-lite-image', resolution: '1K' });
  assert.equal(validLite.response.status, 200);
  assert.equal(validLite.data.results[0].model, 'gemini-3.1-flash-lite-image');
  assert.match(upstreamRequests[3].path, /gemini-3\.1-flash-lite-image:generateContent/);
  assert.equal(upstreamRequests[3].body.generationConfig.imageConfig.imageSize, '1K');

  const brandedOpenAI = await generate({ useIntuvioBrandGuidelines: 'true' });
  assert.equal(brandedOpenAI.response.status, 200);
  const openaiPrompt = upstreamRequests[4].body.prompt;
  assert.match(openaiPrompt, /^A test image\n\nIntuvio Brand Guidelines/);
  for (const rule of ['Inter Tight', '#FFFFFF', '#211446', '#83AEEA', '#6C3DED', '#D4A7F4', '#A1DF83', '#EBD16A', '#EA9460', '#ED6060']) {
    assert.ok(openaiPrompt.includes(rule), `Missing brand rule: ${rule}`);
  }
  assert.match(openaiPrompt, /Never add visible text, numbers, labels, slogans, URLs/);
  assert.match(openaiPrompt, /Do not add an Intuvio logo unless one is provided as a reference/);

  const brandedGemini = await generate({ models: 'gemini-3.1-flash-lite-image', useIntuvioBrandGuidelines: 'true' });
  assert.equal(brandedGemini.response.status, 200);
  assert.equal(upstreamRequests[5].body.contents[0].parts[0].text, openaiPrompt);

  const logoFiles = {
    'wordmark-color': 'intuvio-wordmark-color.png',
    'wordmark-white': 'intuvio-wordmark-white.png',
    'mark-color': 'intuvio-mark-color.png',
    'mark-white': 'intuvio-mark-white.png'
  };
  for (const [logoId, filename] of Object.entries(logoFiles)) {
    const result = await generate({
      models: 'gemini-3.1-flash-lite-image',
      useIntuvioLogo: 'true',
      intuvioLogo: logoId
    });
    assert.equal(result.response.status, 200);
    const request = upstreamRequests.at(-1).body;
    assert.equal(request.contents[0].parts.length, 2);
    assert.match(request.contents[0].parts[0].text, /final supplied reference image is the selected/);
    assert.doesNotMatch(request.contents[0].parts[0].text, /Do not add an Intuvio logo unless one is provided as a reference/);
    assert.equal(request.contents[0].parts[1].inlineData.data,
      fs.readFileSync(path.join(__dirname, '..', 'public', 'brand', filename)).toString('base64'));
  }

  const logoEdit = await generate({ useIntuvioLogo: 'true', intuvioLogo: 'wordmark-color' });
  assert.equal(logoEdit.response.status, 200);
  assert.equal(upstreamRequests.at(-1).path, '/images/edits');
  assert.match(upstreamRequests.at(-1).body, /intuvio-wordmark-color\.png/);

  const xaiLogo = await generate({ models: 'grok-imagine-image-2.0', useIntuvioLogo: 'true', intuvioLogo: 'mark-color' });
  assert.equal(xaiLogo.response.status, 200);
  assert.equal(upstreamRequests.at(-1).body.model, 'grok-imagine-image-2.0');
  assert.match(upstreamRequests.at(-1).body.image.url, /^data:image\/png;base64,/);
  assert.match(upstreamRequests.at(-1).body.prompt, /selected Intuvio-logomark i farger/);

  const bflLogo = await generate({ models: 'flux-2-max', useIntuvioLogo: 'true', intuvioLogo: 'mark-white' });
  assert.equal(bflLogo.response.status, 200);
  const bflRequest = upstreamRequests.findLast((request) => request.path === '/flux-2-max');
  assert.equal(bflRequest.body.input_image,
    fs.readFileSync(path.join(__dirname, '..', 'public', 'brand', 'intuvio-mark-white.png')).toString('base64'));

  const requestCount = upstreamRequests.length;
  const invalidLogo = await generate({ useIntuvioLogo: 'true', intuvioLogo: 'unknown' });
  assert.equal(invalidLogo.response.status, 400);
  const tooManyForGrok = await generate({ models: 'grok-imagine-image-2.0', useIntuvioLogo: 'true', intuvioLogo: 'mark-color' }, 3);
  assert.equal(tooManyForGrok.response.status, 400);
  assert.equal(upstreamRequests.length, requestCount);
  const automaticallyNamed = await generate({ models: 'gpt-image-2.5-sunburst', imageTitle: '' });
  assert.equal(automaticallyNamed.data.results[0].imageTitle, 'Webinar om markedsplan');
  assert.ok(descriptionRequests.length > 0);
  assert.equal(descriptionRequests.at(-1).body.generationConfig.responseMimeType, 'application/json');
  assert.equal(descriptionRequests.at(-1).body.contents[0].parts[1].inlineData.mimeType, 'image/jpeg');

  openaiBlocked = true;
  geminiFailure = { candidates: [{ finishReason: 'NO_IMAGE' }] };
  const comparison = { models: ['gemini-3-pro-image', 'gpt-image-2.5-sunburst'], aspectRatio: '3:4', resolution: '1K' };
  const mixedFailure = await generate(comparison, true);
  assert.equal(mixedFailure.response.status, 502);
  const [emptyResult, openaiResult] = mixedFailure.data.results;
  assert.match(emptyResult.error, /verken bilde eller tekst/);
  assert.equal(emptyResult.debug.attempts.length, 2);
  assert.match(emptyResult.debug.attempts[0].summary, /finishReason=NO_IMAGE/);
  assert.equal(openaiResult.errorCode, 'CONTENT_BLOCKED');
  assert.equal(openaiResult.requestId, 'req_image_test');

  for (const responseBody of [
    { candidates: [{ finishReason: 'IMAGE_SAFETY' }] },
    { promptFeedback: { blockReason: 'SAFETY' } }
  ]) {
    geminiFailure = responseBody;
    const start = upstreamRequests.length;
    const allBlocked = await generate(comparison, true);
    assert.equal(allBlocked.response.status, 422);
    assert.equal(allBlocked.data.results[0].errorCode, 'CONTENT_BLOCKED');
    assert.equal(allBlocked.data.results[0].debug.attempts.length, 1);
    assert.equal(upstreamRequests.length - start, 2);
  }
  assert.ok(upstreamRequests.filter((request) => request.path.includes(':generateContent')).every((request) =>
    !request.body.safetySettings && !request.body.generationConfig?.safetySettings
  ));

  const banana = 'gemini-nano-banana-3';
  const beforeMixed8K = upstreamRequests.length;
  const mixed8K = await generate({ models: [banana, 'gpt-image-2.5-sunburst'], resolution: '8K' });
  assert.equal(mixed8K.response.status, 400);
  assert.equal(upstreamRequests.length, beforeMixed8K);

  const transparent = await generate({ models: banana, outputFormat: 'transparent-png' }, true);
  assert.equal(transparent.response.status, 200);
  const alphaRequest = upstreamRequests.at(-1).body;
  assert.equal(alphaRequest.model, banana);
  assert.equal(alphaRequest.input[1].type, 'image');
  assert.equal(alphaRequest.response_format.background, 'transparent');
  const png = await fetch(`${base}${transparent.data.image}`, { headers: { Cookie: cookie } });
  assert.equal((await sharp(Buffer.from(await png.arrayBuffer())).metadata()).hasAlpha, true);

  const large = await generate({ models: banana, resolution: '8K' });
  assert.equal(large.response.status, 200);
  assert.equal(upstreamRequests.at(-1).body.response_format.image_size, '8K');

  const logoPrompt = 'Lag en AKTIN-logo på gjennomsiktig bakgrunn med primærfarge #6FBAC6. Se aktin.no.';
  const layered = await generate({ models: banana, outputFormat: 'layered-svg', prompt: logoPrompt });
  assert.equal(layered.response.status, 200);
  const svgRequest = upstreamRequests.at(-1).body;
  assert.equal(svgRequest.generation_config.image_config.task, 'svg_layering');
  assert.equal(svgRequest.input[0].text.split('\n\n')[0], logoPrompt);
  assert.match(svgRequest.input[0].text, /Include other logos, wordmarks, and brand symbols only when explicitly requested or supplied/);
  const svgUrl = `${base}${layered.data.results[0].svg}`;
  const deniedSvg = await fetch(svgUrl, { redirect: 'manual' });
  assert.equal(deniedSvg.status, 401);
  const download = await fetch(svgUrl, { headers: { Cookie: cookie } });
  assert.match(download.headers.get('content-disposition'), /^attachment/);
  assert.equal(await download.text(), svg);

  geminiFailure = undefined;
  const legacyGemini = ['gemini-3.1-flash-image', 'gemini-3.1-flash-lite-image', 'gemini-3-pro-image'];
  const legacy = await generate({ models: legacyGemini, resolution: '1K' });
  assert.equal(legacy.response.status, 200);
  assert.deepEqual(legacy.data.results.map(result => result.model), legacyGemini);
  for (const result of legacy.data.results) {
    assert.ok(result.image);
    t.after(() => fs.rmSync(path.join(__dirname, '..', 'public', result.image.replace(/^\//, '')), { force: true }));
  }

  openaiBlocked = false;
  const sunburst = 'gpt-image-2.6-sunburst';
  const flare = 'gpt-image-2.6-flare';
  const fast = 'flux-3.1-image-fast';
  const quality = 'flux-3.1-image-quality';
  const grok = 'grok-imagine-image-2.0';
  const beforeInvalidSettings = upstreamRequests.length;
  const invalid = await generate({ models: 'gpt-image-2', modelSettings: JSON.stringify({ 'gpt-image-2': { quality: 'max' } }) });
  assert.equal(invalid.response.status, 400);
  assert.equal(upstreamRequests.length, beforeInvalidSettings);

  const modelSettings = {
    [sunburst]: { quality: 'max', complexity: 'high' },
    [flare]: { quality: 'low', complexity: 'low' },
    [grok]: { quality: 'low' },
    [banana]: { thinkingLevel: 'minimal' }
  };
  const comparisonModels = [sunburst, flare, fast, quality, grok, banana];
  for (const withReferences of [false, true]) {
    const firstRequest = upstreamRequests.length;
    const configured = await generate({ models: comparisonModels, resolution: '2K', aspectRatio: '1:1',
      modelSettings: JSON.stringify(modelSettings) }, withReferences);
    assert.equal(configured.response.status, 200);
    assert.deepEqual(configured.data.results.map(result => result.model), comparisonModels);
    for (const result of configured.data.results) {
      assert.ok(result.image);
      assert.deepEqual(result.settings, modelSettings[result.model] || {});
      t.after(() => fs.rmSync(path.join(__dirname, '..', 'public', result.image.replace(/^\//, '')), { force: true }));
    }
    const requests = upstreamRequests.slice(firstRequest);
    const fluxRequests = requests.filter(request => request.path === '/flux-3.1-image');
    assert.deepEqual(fluxRequests.map(request => request.body.mode).sort(), ['fast', 'quality']);
    for (const { body } of fluxRequests) {
      assert.equal(body.resolution, '2k');
      assert.equal(body.aspect_ratio, '1:1');
      assert.equal(body.input_image, undefined);
      assert.equal(body.images?.length || 0, withReferences ? 1 : 0);
    }
    assert.equal(requests.find(request => request.path === '/v1beta/interactions').body.generation_config.thinking_level, 'minimal');
    assert.equal(requests.find(request => request.body?.model === grok).body.quality, 'low');
    for (const id of [sunburst, flare]) {
      if (withReferences) {
        const request = requests.find(item => item.path === '/images/edits' && typeof item.body === 'string' && item.body.includes(id));
        assert.ok(request.body.includes(`name="quality"\r\n\r\n${modelSettings[id].quality}\r\n`));
        assert.ok(request.body.includes(`name="complexity"\r\n\r\n${modelSettings[id].complexity}\r\n`));
      } else {
        const { body } = requests.find(request => request.body?.model === id);
        assert.equal(body.quality, modelSettings[id].quality);
        assert.equal(body.complexity, modelSettings[id].complexity);
      }
    }
  }

  const adviceInput = { prompt: 'Lag en plakat med lesbar tekst.', aspectRatio: '1:1', resolution: '1K', referenceCount: 2 };
  const askAdvice = (fields, authenticated = true) => fetch(`${base}/api/image/model-advice`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(authenticated && { Cookie: cookie }) },
    body: JSON.stringify({ ...adviceInput, ...fields })
  });
  const beforeAdvice = upstreamRequests.length;
  assert.equal((await askAdvice({}, false)).status, 401);
  const adviceResponse = await askAdvice({});
  assert.equal(adviceResponse.status, 200);
  const advice = await adviceResponse.json();
  assert.deepEqual(advice.suggestions.map(item => item.model), [sunburst, fast]);
  assert.deepEqual(advice.suggestions[0].settings, { quality: 'high', complexity: 'medium' });
  assert.equal(adviceRequests[0].referenceCount, 2);
  assert.ok(adviceRequests[0].models.every(item => !legacyGemini.includes(item.id)));

  const svgAdviceResponse = await askAdvice({ outputFormat: 'layered-svg' });
  const svgAdvice = await svgAdviceResponse.json();
  assert.equal(svgAdviceResponse.status, 200);
  assert.deepEqual(adviceRequests[1].models.map(item => item.id), [banana]);
  assert.deepEqual(svgAdvice.suggestions.map(item => item.model), [banana]);
  assert.equal(svgAdvice.outputFormat, 'layered-svg');
  assert.equal(upstreamRequests.length, beforeAdvice, 'Advice only calls the text model');
});
