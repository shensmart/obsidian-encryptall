const fs = require('fs');
const path = require('path');

// Always package the build that just passed type checking; never stage or commit source files.
const manifest = JSON.parse(fs.readFileSync('manifest.json', 'utf8'));
const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
if (manifest.version !== pkg.version) throw new Error('Package and manifest versions differ');
fs.mkdirSync('release', { recursive: true });
for (const name of ['main.js', 'manifest.json', 'styles.css']) {
    fs.copyFileSync(name, path.join('release', name));
}
