const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

module.exports = () => {
  const file = path.join(__dirname, '../../data/creator-post-cache.json');
  if (!fs.existsSync(file)) return '';
  const bytes = fs.readFileSync(file);
  return createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
};
