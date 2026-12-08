# UniFind DNTU

Hệ thống tìm kiếm, tiếp nhận và hoàn trả tài sản thất lạc dành cho Trường Đại học Công nghệ Đồng Nai.

- [Website chính](https://unifind-dntu.pages.dev/)
- [Đăng nhập](https://unifind-dntu.pages.dev/login)
- [Trạng thái API](https://unifind-dntu.pages.dev/api/health)
- [Thông tin phiên bản](https://unifind-dntu.pages.dev/release.json)
- [Issues](https://github.com/CodeWithBao/foundapp/issues)

## Chức năng

| Vai trò | Chức năng |
| --- | --- |
| USER | Đăng tin báo mất/nhặt được, tìm kiếm, đối soát, nhắn tin, thông báo, yêu cầu nhận lại tài sản, hỗ trợ bằng Cú DNTU. |
| STAFF | Tiếp nhận, quản lý vật phẩm, xác minh yêu cầu, bàn giao và xử lý ticket hỗ trợ. |
| ADMIN | Quản lý tài khoản, phân quyền, kiểm duyệt, danh mục, địa điểm, cài đặt, nhật ký và thống kê phiên online. |

Trang chủ hiển thị thống kê cộng đồng từ dữ liệu hệ thống; chỉ ADMIN được xem thống kê online. Cú DNTU sử dụng Gemini cho hướng dẫn và PostgreSQL cho tra cứu vật phẩm công khai.

## Kiến trúc Production

```text
Trình duyệt
    |
Cloudflare Pages (React 19, Vite, Tailwind CSS)
    |
Service Binding UNIFIND_API (/api/*)
    |
Cloudflare Worker (TypeScript)
    |                    |
Hyperdrive              Gemini API
    |
Supabase PostgreSQL
```

Production: `unifind-dntu` (Pages), `unifind-api-production` (Worker). Backend Go được giữ để kiểm thử và tương thích; không phải đường xử lý API Production hiện tại. Preview Firebase là môi trường riêng.

## Phát triển cục bộ

Yêu cầu Node.js 24, npm; Go theo phiên bản trong `backend/go.mod` nếu kiểm thử backend. Dùng cơ sở dữ liệu kiểm thử riêng, không dùng Production để phát triển.

```bash
npm ci --ignore-scripts
npm run dev
npm run lint
npm run typecheck:worker
npm run test:worker-postgres
npm run test:production-guard
npm run build
```

Vite mặc định chạy tại `http://localhost:5173`. API cục bộ được proxy đến backend tại cổng 8080 hoặc địa chỉ được cấu hình qua `VITE_DEV_API_TARGET`. Cấu hình môi trường theo các file `.env.example`; không commit file chứa giá trị thực.

Kiểm thử tích hợp PostgreSQL dùng `POSTGRES_TEST_URL` trỏ tới database kiểm thử độc lập. CI tự cung cấp PostgreSQL test service và chạy kiểm thử Go, Worker, lint, dependency audit, secret scan và release artifact.

## Tài khoản và kiểm thử nhắn tin

Đăng nhập bằng email/MSSV hoặc Google theo chính sách xác thực hiện hành. Không công bố mật khẩu hay tài khoản đặc quyền trong repository.

| Tài khoản kiểm thử | Vai trò | Mục đích |
| --- | --- | --- |
| USER A | USER | Đăng tin, bắt đầu hội thoại |
| USER B | USER | Xem bài của USER A, gửi và nhận tin nhắn |
| STAFF | STAFF | Xác minh, bàn giao, xử lý ticket |
| ADMIN | ADMIN | Kiểm tra phân quyền và quản trị |

Owner cấp thông tin đăng nhập riêng qua kênh bảo mật. USER B cần được đăng ký bằng địa chỉ email DNTU được phép sử dụng; không tạo bằng cách seed lại dữ liệu Production. Mỗi tài khoản sử dụng mật khẩu riêng, mạnh.

Để kiểm thử chat: mở USER A và USER B bằng hai hồ sơ trình duyệt độc lập; đăng hoặc chọn bài kiểm thử được phép, mở hội thoại, gửi tin hai chiều, tải lại để xác nhận lịch sử và kiểm tra tài khoản khác không đọc được hội thoại. Không đưa thông tin cá nhân thực vào dữ liệu test.

## Phát hành Production

1. Tạo nhánh feature/fix/chore và Pull Request vào main.
2. Đợi tất cả Quality checks PASS trên đúng SHA của PR.
3. Merge hợp lệ theo ruleset, đợi Quality checks của SHA mới trên main.
4. Mở [Production deployment gate](https://github.com/CodeWithBao/foundapp/actions/workflows/deploy-production.yml), chọn nhánh main, nhập full SHA và confirmation `DEPLOY FOUNDAPP PRODUCTION`.
5. Xác minh health, release SHA, Gemini và các nghiệp vụ bị ảnh hưởng trên website chính. Rollback theo chính sách nếu cần.

Credential Production chỉ lưu trong GitHub Environment `production` hoặc secret binding của Worker. Giữ nguyên JWT_SECRET hiện hành; không ghi đè trong lần deploy thông thường. Không thêm secret vào README, biến công khai hoặc mã frontend.

## Quy định phát hành và bảo mật

### Official environments

- Production: branch `main`, Cloudflare Pages project `unifind-dntu`, URL `https://unifind-dntu.pages.dev/`.
- Preview: branch `firebase-preview`, URL `https://firebase-preview.unifind-dntu.pages.dev/`.
- Preview files, credentials, environment settings, and deployment behavior are independent. Production-policy work must not modify them.

### Default development authority

- For normal code changes, fixes, optimizations, and features, AI may read, edit, build, test, commit, push a development branch, and create or update a pull request.
- Never push directly to `main`, merge `main`, deploy Production, or change the official website without a valid release command for the current release.
- A valid Production release command is exactly an unambiguous instruction such as `Deploy lên nhánh chính`, `Deploy website chính thức`, or `Deploy Production`.
- If the user only says `deploy` without naming an environment, ask which environment. Release authority applies once and cannot be reused for later changes.
- Never bypass CI. Do not merge or deploy a candidate whose required checks have not passed for the exact candidate SHA.

### Production

- Production changes are permitted only through `.github/workflows/deploy-production.yml` on `main`.
- Never add a production trigger other than `workflow_dispatch`.
- Production candidates must be full commit SHAs and must exactly match the selected `main` workflow ref.
- Both `github.actor` and `github.triggering_actor` must be explicitly authorized. `CodeWithBao` is the sole default. A second automation identity is allowed only through the repository variable `UNIFIND_PRODUCTION_AI_ACTOR`.
- Do not weaken or bypass the confirmation, provenance, Quality checks, secret-scan, environment, concurrency, or credential gates.
- Keep production mutation disabled until a separately reviewed change implements and documents the deployment operation.
- Production credentials belong only in the `production` GitHub environment. Never expose them to preflight jobs, logs, pull requests, or Preview workflows.
- Do not enable automatic Production deployment from `push`, `pull_request`, merge, `schedule`, `workflow_run`, Cloudflare Git integration, Deploy Hooks, or Render Auto Deploy.

### Safety boundaries

- Firebase migration must not enter Production before explicit acceptance.
- Do not delete production data, rename domains, enable Billing or Blaze, publish secrets, or disable Render/Supabase before a safe migration is approved.
- A rollback is allowed only within the current release authority, after compatibility and data safety have been verified. Otherwise fail closed.

### Ownership and review

- Changes to production policy, GitHub workflows, release guards, repository instructions, or ownership rules require review from `@CodeWithBao`.
- Do not commit secrets, generated credentials, database exports, or production data.
