import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import react from '@vitejs/plugin-react';
import { build } from 'vite';

const root = fileURLToPath(new URL('../../', import.meta.url));
const entry = fileURLToPath(new URL('../../src/pages/public/LoginPage.jsx', import.meta.url));

async function buildLogin({ mode = 'firebase-preview', project = 'unifind-dev', auth = 'firebase', flag, prod = true } = {}) {
  const settings = {
    PROD: prod,
    VITE_FIREBASE_PROJECT_ID: project,
    VITE_AUTH_MODE: auth,
    VITE_ENABLE_DEMO_LOGIN: flag,
  };
  const result = await build({
    root,
    mode,
    configFile: false,
    envDir: false,
    publicDir: false,
    logLevel: 'silent',
    plugins: [react()],
    define: Object.fromEntries(Object.entries(settings).map(([key, value]) => [
      `import.meta.env.${key}`, JSON.stringify(value) ?? 'undefined',
    ])),
    build: {
      write: false,
      minify: true,
      lib: { entry, formats: ['es'] },
      rolldownOptions: { external: (_id, importer) => Boolean(importer) },
    },
  });
  const { output } = Array.isArray(result) ? result[0] : result;
  return output.find(chunk => chunk.type === 'chunk' && chunk.isEntry).code;
}

const previewOnly = ['preview-demo-login-heading', 'Sinh viên', 'Cán bộ', 'Quản trị', 'user@dntu.edu.vn', 'staff@dntu.edu.vn', 'admin@dntu.edu.vn'];

for (const [name, settings, enabled = false] of [
  ['opted-in Firebase Preview build', { flag: 'true' }, true],
  ['production build with the flag set', { mode: 'production', flag: 'true' }],
  ['Firebase Preview build targeting a different project', { project: 'unifind-dev-other', flag: 'true' }],
  ['Firebase Preview build without Firebase auth', { auth: '', flag: 'true' }],
  ['Firebase Preview build without the opt-in flag', {}],
  ['Firebase Preview build with a nonmatching flag', { flag: 'TRUE' }],
  ['development with Preview mode requested', { prod: false, flag: 'true' }],
]) {
  test(`demo login is ${enabled ? 'present in' : 'omitted from'} the ${name}`, async () => {
    const code = await buildLogin(settings);
    for (const marker of previewOnly) {
      assert.equal(code.includes(marker), enabled, 'Demo UI and accounts must be isolated to opted-in Preview artifacts');
    }
    assert.equal(/(['"`])123456\1/.test(code), enabled, 'The demo password must be isolated to opted-in Preview artifacts');
    // The manual form uses a neutral placeholder in both environments.
    assert.ok(code.includes('email@dntu.edu.vn'));
    assert.ok(code.includes('Đăng nhập DNTU'));
    assert.ok(code.includes('Đăng nhập bằng Google'));
  });
}
