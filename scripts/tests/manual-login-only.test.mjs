import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { build } from 'vite';
import { mockUsers } from '../../src/data/users.js';

const entry = fileURLToPath(new URL('../../src/pages/public/LoginPage.jsx', import.meta.url));
const markers = ['Tài khoản trải nghiệm nhanh', 'Đang đăng nhập nhanh', 'user@dntu.edu.vn', 'staff@dntu.edu.vn', 'admin@dntu.edu.vn'];

for (const [mode, auth, project] of [['production', 'firebase', 'unifind-bf9cb'], ['production', 'legacy', '']]) {
  test(`${mode} build has only manual and Google sign-in even if an old opt-in flag is set`, async () => {
    const result = await build({
      mode, configFile: false, envDir: false, publicDir: false, logLevel: 'silent', plugins: [react()],
      define: {
        'import.meta.env.VITE_AUTH_MODE': JSON.stringify(auth),
        'import.meta.env.VITE_FIREBASE_PROJECT_ID': JSON.stringify(project),
        'import.meta.env.VITE_ENABLE_DEMO_LOGIN': '"true"',
      },
      build: { write: false, lib: { entry, formats: ['es'] }, rolldownOptions: { external: (_id, importer) => Boolean(importer) } },
    });
    const { output } = Array.isArray(result) ? result[0] : result;
    const code = output.find(chunk => chunk.type === 'chunk' && chunk.isEntry).code;
    for (const marker of markers) assert.ok(!code.includes(marker));
    assert.doesNotMatch(code, /(['"`])123456\1/);
    for (const label of ['Đăng nhập DNTU', 'Đăng nhập bằng Google', 'Quên mật khẩu?', 'Ghi nhớ đăng nhập', 'Đăng ký ngay']) {
      assert.ok(code.includes(label), `Missing ${label}`);
    }
  });
}

test('user fixtures never include a credential field', () => {
  assert.ok(mockUsers.length > 0);
  assert.ok(mockUsers.every(user => !Object.hasOwn(user, 'password')));
});
