const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const uploadAppUri = 'ui://image-studio/reference-upload.html';
const mimeType = 'text/html;profile=mcp-app';

function claudeWidgetDomain(origin) {
  const hash = createHash('sha256').update(`${origin}/mcp`).digest('hex').slice(0, 32);
  return `${hash}.claudemcpcontent.com`;
}

function isWidgetUpload(req) {
  return req.method === 'POST' && /^\/mcp\/upload-widget\/[a-f0-9]{64}$/.test(req.path);
}

function loadUploadApp() {
  const template = fs.readFileSync(path.join(__dirname, 'widgets', 'reference-upload.html'), 'utf8');
  const bundle = fs.readFileSync(require.resolve('@modelcontextprotocol/ext-apps/app-with-deps'), 'utf8');
  // The bundled browser SDK is self-contained. Keep its exported App name available to the widget.
  const exports = /\bexport\s*\{([^{}]+)\};\s*$/.exec(bundle);
  const appExport = exports?.[1].split(',').map(name => name.trim())
    .find(name => name === 'App' || / as App$/.test(name));
  if (!appExport) throw new Error('Kunne ikke laste MCP Apps SDK for bildeopplasting.');
  const appBinding = appExport.split(' as ')[0];
  const sdk = bundle.slice(0, exports.index) + `\nconst McpUploadApp = ${appBinding};\n`;
  return template.replace('/* MCP_APPS_SDK */', () => sdk.replace(/<\/script/gi, '<\\/script'));
}

function registerUploadApp(server, origin, html) {
  server.registerResource('Image Studio – referansebilde', uploadAppUri, { mimeType }, async () => ({
    contents: [{
      uri: uploadAppUri,
      mimeType,
      text: html,
      _meta: { ui: { domain: claudeWidgetDomain(origin), csp: { connectDomains: [origin] } } }
    }]
  }));
}

module.exports = { uploadAppUri, claudeWidgetDomain, isWidgetUpload, loadUploadApp, registerUploadApp };
