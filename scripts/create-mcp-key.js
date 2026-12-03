const { createHash, randomBytes } = require('node:crypto');

const id = process.argv[2];
if (!/^[a-zA-Z0-9_-]{1,40}$/.test(id || '')) {
  console.error('Bruk: npm run mcp:key -- <person-id>');
  process.exitCode = 1;
} else {
  const key = randomBytes(32).toString('hex');
  const sha256 = createHash('sha256').update(key).digest('hex');
  console.log('Personlig nøkkel til klienten:');
  console.log(key);
  console.log('\nKonto som legges i MCP_ACCOUNTS_JSON på serveren:');
  console.log(JSON.stringify({ id, sha256, imagesPerDay: 10, videoUsdPerDay: 3 }));
}
