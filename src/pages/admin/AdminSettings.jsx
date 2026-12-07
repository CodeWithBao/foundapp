import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Save, Bell, Globe } from 'lucide-react';
import PageHeader from '../../components/common/PageHeader';
import Button from '../../components/common/Button';
import Input from '../../components/common/Input';
import adminService from '../../services/adminService';

export default function AdminSettings() {
  const [settings, setSettings] = useState({
    systemName: 'UniFind DNTU',
    slogan: 'Hệ thống tìm kiếm và nhận lại đồ thất lạc Trường Đại học Đồng Nai',
    contactEmail: 'unifind@dntu.edu.vn',
    supportPhone: '0251 382 2263',
    storageRetentionDays: '30',
    requireProof: true,
  });

  const [loading, setLoading] = useState(true);

  useEffect(() => {
    adminService.getSettings().then(remote => setSettings(prev => ({ ...prev, ...remote }))).catch(error => toast.error(error.message || 'Không thể tải cài đặt.')).finally(() => setLoading(false));
  }, []);

  const handleChange = (e) => {
    const { name, value, type, checked } = e.target;
    setSettings((prev) => ({
      ...prev,
      [name]: type === 'checkbox' ? checked : value,
    }));
  };

  const handleSave = async (e) => {
    e.preventDefault();
    try {
      await adminService.updateSettings({ ...settings, storageRetentionDays: Number(settings.storageRetentionDays) });
      toast.success('Đã lưu cài đặt hệ thống!');
    } catch (error) {
      toast.error(error.message || 'Không thể lưu cài đặt.');
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Cài đặt hệ thống"
        subtitle="Quản lý cấu hình chung, chính sách lưu kho và hành động phát triển"
      />

      <form onSubmit={handleSave} className="space-y-6">
        {/* Cài đặt chung */}
        <div className="bg-white p-6 rounded-card border border-cream-300 shadow-card">
          <div className="flex items-center gap-2 mb-4 pb-3 border-b border-cream-200">
            <Globe className="w-5 h-5 text-burgundy-600" />
            <h2 className="text-lg font-semibold text-text-dark">Cài đặt chung</h2>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <Input
              label="Tên hệ thống"
              name="systemName"
              value={settings.systemName}
              onChange={handleChange}
            />
            <Input
              label="Slogan"
              name="slogan"
              value={settings.slogan}
              onChange={handleChange}
            />
            <Input
              label="Email liên hệ"
              name="contactEmail"
              type="email"
              value={settings.contactEmail}
              onChange={handleChange}
            />
            <Input
              label="Số điện thoại hỗ trợ"
              name="supportPhone"
              value={settings.supportPhone}
              onChange={handleChange}
            />
          </div>
        </div>

        {/* Cài đặt thông báo & bàn giao */}
        <div className="bg-white p-6 rounded-card border border-cream-300 shadow-card">
          <div className="flex items-center gap-2 mb-4 pb-3 border-b border-cream-200">
            <Bell className="w-5 h-5 text-burgundy-600" />
            <h2 className="text-lg font-semibold text-text-dark">Cài đặt thông báo & bàn giao</h2>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 items-center">
            <Input
              label="Thời gian tự động lưu kho (ngày)"
              name="storageRetentionDays"
              type="number"
              value={settings.storageRetentionDays}
              onChange={handleChange}
            />
            <div className="flex items-center gap-3 pt-6">
              <input
                type="checkbox"
                id="requireProof"
                name="requireProof"
                checked={settings.requireProof}
                onChange={handleChange}
                className="w-4 h-4 text-burgundy-600 border-cream-400 rounded focus:ring-burgundy-500"
              />
              <label htmlFor="requireProof" className="text-sm font-medium text-text-dark cursor-pointer">
                Yêu cầu minh chứng khi nhận lại đồ (Claim)
              </label>
            </div>
          </div>
        </div>

        <div className="flex justify-end">
          <Button type="submit" variant="primary" icon={Save} disabled={loading}>
            Lưu thay đổi
          </Button>
        </div>
      </form>

    </div>
  );
}
