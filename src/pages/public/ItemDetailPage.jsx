import SaveItemButton from '../../components/common/SaveItemButton';
import { useState, useEffect, useLayoutEffect, useCallback, useRef } from 'react';
import { useParams, useNavigate, Link, useLocation, useNavigationType } from 'react-router-dom';
import {
  Home, ArrowLeft, MapPin, Calendar, Eye, Phone, Mail,
  Share2, ShieldAlert, ChevronRight,
  Send, MessageCircle, ShieldCheck, Smartphone, Sparkles,
  FileText, Star, Heart, ExternalLink, Building2, Lock
} from 'lucide-react';
import itemService from '../../services/itemService';
import claimService from '../../services/claimService';
import { getAuthSessionKey } from '../../services/apiClient';
import { IMAGE_ACCEPT } from '../../utils/selectedImages';
import { useAuth } from '../../context/AuthContext';
import Button from '../../components/common/Button';
import Modal from '../../components/common/Modal';
import Textarea from '../../components/common/Textarea';
import ReportModal from '../../components/common/ReportModal';
import Avatar from '../../components/common/Avatar';
import ItemCard from '../../components/common/ItemCard';
import CategoryIcon from '../../components/common/CategoryIcon';
import LoadingSkeleton from '../../components/common/LoadingSkeleton';
import ItemChatModal from '../../components/chat/ItemChatModal';
import ItemGallery from '../../components/item/ItemGallery';
import { formatDate, formatRelative, getItemOwnerId, isSameEntityId } from '../../utils';
import { STORAGE_KEYS } from '../../constants';
import storageService from '../../services/storageService';
import scrollRestorationService from '../../services/scrollRestorationService';
import { toast } from 'sonner';
import { getCampusLocationUrl, getCanonicalLocation } from '../../data/locations';

function ItemDetailLoading() {
  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-12 bg-[#F8F6F3] min-h-screen">
      <LoadingSkeleton type="detail" count={4} />
    </div>
  );
}

export default function ItemDetailPage() {
  const { id } = useParams();
  const { user, loading, verificationError } = useAuth();
  if (loading) return <ItemDetailLoading />;

  // Contact data, dialogs and drafts belong to this item and verified actor only.
  return <ItemDetail key={JSON.stringify([id, user?.id ?? null])} id={id} user={user} verificationError={verificationError} />;
}

function ItemDetail({ id, user, verificationError }) {
  const navigate = useNavigate();
  const location = useLocation();
  const navType = useNavigationType();

  const [item, setItem] = useState(null);
  const [similarItems, setSimilarItems] = useState(null);
  const [showContact, setShowContact] = useState(false);
  const [contactLoading, setContactLoading] = useState(false);
  const [fullContact, setFullContact] = useState(null);
  const [contactError, setContactError] = useState('');
  const [showReportModal, setShowReportModal] = useState(false);
  const [showChatModal, setShowChatModal] = useState(false);
  const [showClaimModal, setShowClaimModal] = useState(false);
  const [claimReason, setClaimReason] = useState('');
  const [claimEvidence, setClaimEvidence] = useState('');
  const [claimImage, setClaimImage] = useState(null);
  const [claimError, setClaimError] = useState('');
  const [submittingClaim, setSubmittingClaim] = useState(false);
  const [showFoundModal, setShowFoundModal] = useState(false);
  const claimPending = useRef(false);
  const contactPending = useRef(false);
  const mounted = useRef(false);
  const handledResume = useRef(null);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    let active = true;
    async function loadItem() {
      let data;
      try {
        data = await itemService.getItemById(id);
        if (!data?.id) throw new Error('Không thể tải thông tin vật phẩm');
      } catch (error) {
        if (active && mounted.current) {
          toast.error(error.message || 'Không thể tải thông tin vật phẩm');
          navigate('/search');
        }
        return;
      }
      if (!active || !mounted.current) return;
      setItem(data);

      // Recommendations are optional. Never block or redirect the primary detail for them.
      try {
        const related = await itemService.getItems({ category: data.category });
        if (active && mounted.current) setSimilarItems(related.filter(i => !isSameEntityId(i.id, data.id)).slice(0, 4));
      } catch {
        if (active && mounted.current) setSimilarItems([]);
      }
    }
    void loadItem();
    return () => { active = false; };
  }, [id, navigate]);

  useEffect(() => {
    if (!item || similarItems === null || navType !== 'POP') return;
    const snap = scrollRestorationService.getSnapshot(`/items/${id}`);
    if (snap) {
      return scrollRestorationService.restorePosition({
        itemId: snap.itemId,
        cardTop: snap.cardTop,
        scrollY: snap.scrollY,
        onComplete: () => scrollRestorationService.consumeSnapshot(),
      });
    }
  }, [item, similarItems, id, navType]);

  const getReporterInfo = () => {
    if (!item) return null;
    if (item.user?.id) {
      return {
        ...item.user,
        id: item.user.id,
        name: item.user.name || item.contactName || 'Người dùng DNTU',
        avatar: item.user.avatar_url || item.user.avatar || '',
        role: item.user.role || 'Sinh viên DNTU',
      };
    }
    const users = storageService.get(STORAGE_KEYS.USERS) || [];
    const ownerId = getItemOwnerId(item);
    const found = users.find(u => isSameEntityId(u.id, ownerId));
    return found || {
      id: ownerId,
      name: item.contactName || 'Người dùng DNTU',
      role: 'Sinh viên DNTU',
      faculty: '',
      phone: item.contactPhone || '',
      email: item.contactEmail || '',
      avatar: '',
    };
  };

  const ownerId = getItemOwnerId(item);
  const isMyPost = isSameEntityId(user?.id, ownerId);
  const isReturned = item?.status === 'RETURNED';
  const isFound = item?.type === 'FOUND' || item?.status === 'FOUND';
  const itemAvailable = Boolean(item && !isReturned && item.status !== 'CLOSED' && !item.is_locked && !item.isLocked);
  const canClaim = itemAvailable && isFound && !isMyPost;
  const isOfficeKept = Boolean(
    item && (item.keepingItem === false || item.storageLocation || item.holderType === 'STAFF' || item.status === 'HANDED_OVER')
  );

  const signInFor = useCallback((resumeAction, message) => {
    if (verificationError) {
      toast.error(verificationError);
      return;
    }
    if (message) toast.error(message);
    navigate('/login', {
      state: {
        from: {
          pathname: location.pathname,
          search: location.search,
          hash: location.hash,
          state: { ...location.state, resumeAction },
        },
        resumeAction,
      },
    });
  }, [location, navigate, verificationError]);

  const handleOpenClaim = () => {
    if (!canClaim) return;
    if (!user) {
      signInFor('claim', 'Vui lòng đăng nhập để gửi yêu cầu nhận đồ.');
      return;
    }
    setShowClaimModal(true);
  };

  const handleClaimSubmit = async event => {
    event.preventDefault();
    if (!user || !canClaim || claimPending.current) return;
    const session = getAuthSessionKey();
    if (!session) {
      setClaimError('Phiên đăng nhập đã thay đổi. Vui lòng đăng nhập lại để gửi yêu cầu.');
      return;
    }
    const reason = claimReason.trim();
    const secretDetails = claimEvidence.trim();
    if (!reason || !secretDetails) {
      setClaimError('Vui lòng nhập lý do nhận đồ và đặc điểm nhận dạng để xác minh.');
      return;
    }

    const isCurrent = () => mounted.current && session === getAuthSessionKey();
    claimPending.current = true;
    setSubmittingClaim(true);
    setClaimError('');
    let evidenceUrl = claimImage?.url;
    let sendingClaim = false;
    try {
      if (claimImage && !evidenceUrl) {
        evidenceUrl = await claimService.uploadClaimEvidence(claimImage.file);
        if (!isCurrent()) return;
        setClaimImage({ ...claimImage, url: evidenceUrl });
      }
      sendingClaim = true;
      await claimService.createClaim({
        itemId: item.id,
        reason,
        secretDetails,
        evidences: evidenceUrl ? [evidenceUrl] : [],
      });
      if (!isCurrent()) return;
      toast.success('Yêu cầu nhận đồ đã được gửi! Cán bộ quản lý DNTU sẽ liên hệ xác minh.');
      setShowClaimModal(false);
      setClaimReason('');
      setClaimEvidence('');
      setClaimImage(null);
    } catch (error) {
      if (!isCurrent()) return;
      setClaimError(sendingClaim && error.isUncertain
        ? 'Chưa xác nhận được yêu cầu đã gửi hay chưa. Bạn có thể thử lại với nội dung không đổi để tránh gửi trùng.'
        : error.message || 'Không thể gửi yêu cầu.');
    } finally {
      claimPending.current = false;
      if (mounted.current) setSubmittingClaim(false);
    }
  };

  const handleShare = () => {
    navigator.clipboard?.writeText(window.location.href);
    toast.success('Đã sao chép liên kết vào bộ nhớ tạm!');
  };

  const handleReportViolation = () => {
    setShowReportModal(true);
  };

  const handleBack = () => {
    if ((window.history.state && window.history.state.idx > 0) || window.history.length > 1) {
      navigate(-1);
    } else {
      const snap = scrollRestorationService.getLastSnapshot();
      navigate(location.state?.returnPath || snap?.fullPath || '/search');
    }
  };

  const handleSimilarItemClick = (simItem, e) => {
    const cardEl = document.getElementById(`item-card-${simItem.id}`) || e?.currentTarget;
    const cardTop = cardEl ? cardEl.getBoundingClientRect().top : null;
    scrollRestorationService.saveSnapshot({
      path: `/items/${id}`,
      fullPath: window.location.pathname + window.location.search,
      scrollY: window.scrollY || document.documentElement.scrollTop || 0,
      itemId: simItem.id,
      cardTop,
    });
    navigate(`/items/${simItem.id}`, {
      state: {
        from: 'detail',
        returnPath: `/items/${id}`,
        itemId: simItem.id,
      }
    });
  };

  const handleToggleContact = useCallback(async () => {
    if (isMyPost || isOfficeKept || contactPending.current) return;
    if (!user) {
      signInFor('revealContact', 'Vui lòng đăng nhập để xem thông tin liên hệ.');
      return;
    }
    if (showContact) {
      setShowContact(false);
      setContactError('');
      return;
    }
    const session = getAuthSessionKey();
    if (!session) return;
    const isCurrent = () => mounted.current && session === getAuthSessionKey();

    contactPending.current = true;
    setContactLoading(true);
    setContactError('');
    try {
      const contact = await itemService.getItemContact(id);
      if (!isCurrent()) return;
      const phone = String(contact?.phone || '').trim();
      const email = String(contact?.email || '').trim();
      if (!phone && !email) throw new Error('Người đăng chưa cung cấp thông tin liên hệ.');
      setFullContact({ phone, email });
      setShowContact(true);
    } catch (error) {
      if (!isCurrent()) return;
      const message = error.message || 'Không thể tải thông tin liên hệ.';
      setFullContact(null);
      setShowContact(false);
      setContactError(message);
      toast.error(message);
    } finally {
      contactPending.current = false;
      if (mounted.current) setContactLoading(false);
    }
  }, [id, isMyPost, isOfficeKept, showContact, signInFor, user]);

  useEffect(() => {
    const resumeAction = location.state?.resumeAction;
    if (!item || !['contact', 'revealContact', 'claim'].includes(resumeAction) || handledResume.current === location.key) return;
    if (!user) {
      if (!verificationError) {
        handledResume.current = location.key;
        signInFor(resumeAction);
      }
      return;
    }

    handledResume.current = location.key;
    if (resumeAction === 'contact' && !isMyPost && ownerId) setShowChatModal(true);
    if (resumeAction === 'revealContact') void handleToggleContact();
    if (resumeAction === 'claim' && canClaim) setShowClaimModal(true);
    navigate(`${location.pathname}${location.search}${location.hash}`, {
      replace: true,
      state: { ...location.state, resumeAction: null },
    });
  }, [canClaim, handleToggleContact, isMyPost, item, location, navigate, ownerId, signInFor, user, verificationError]);

  if (!item) return <ItemDetailLoading />;

  const reporter = getReporterInfo();
  const hasImages = item.images && item.images.length > 0;
  const handleOpenChat = () => {
    if (!user) {
      signInFor('contact', 'Vui lòng đăng nhập để trao đổi tin nhắn riêng.');
      return;
    }
    if (isMyPost) {
      toast.info('Đây là bài đăng của bạn. Khi có người quan tâm, tin nhắn sẽ gửi đến hộp thư của bạn.');
      return;
    }
    setShowChatModal(true);
  };

  const handleManagePost = () => {
    navigate(`/my-posts?edit=${encodeURIComponent(item.id)}`);
  };
  
  // Chỉ hiển thị ảnh thật gắn với bản ghi; không ghép ảnh demo vào gallery production.
  const galleryImages = hasImages ? item.images : [];

  const categoryText = typeof item.category === 'object' && item.category !== null
    ? item.category.name || ''
    : item.category || item.categoryName || 'Vật phẩm';
  const locationText = typeof item.location === 'object' && item.location !== null
    ? item.location.name || ''
    : item.location || item.locationName || 'Khuôn viên DNTU';
  const campusLocation = getCanonicalLocation({
    ...(typeof item.location === 'object' && item.location !== null ? item.location : {}),
    id: item.location_id || item.locationId,
    name: locationText,
  });
  const campusUrl = getCampusLocationUrl(campusLocation || locationText);
  const campusPhoto = campusLocation?.image_url || '/campus/places/aerial.webp';

  return (
    <div className="bg-[#F8F6F3] min-h-screen pb-8 sm:pb-12 font-sans">
      {/* Top Breadcrumb Navigation bar according to mockup 05_item_detail */}
      <div className="bg-white border-b border-[#E8E2DD]">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-3.5 flex flex-col min-[430px]:flex-row min-[430px]:items-center justify-between gap-3 text-xs sm:text-sm">
          {/* Breadcrumb */}
          <nav className="flex items-center gap-2 text-gray-600">
            <Link to="/" className="hover:text-[#741216] transition-colors flex items-center">
              <Home className="w-4 h-4" />
            </Link>
            <span className="text-gray-300">›</span>
            <Link to="/search" className="hover:text-[#741216] transition-colors">
              Tìm đồ thất lạc
            </Link>
            <span className="text-gray-300">›</span>
            <span className="text-[#741216] font-semibold truncate max-w-xs sm:max-w-md">
              {item.title}
            </span>
          </nav>

          {/* Quick Actions */}
          <div className="flex w-full flex-wrap items-center justify-between gap-3 min-[430px]:w-auto min-[430px]:justify-end">
            <button
              type="button"
              onClick={handleBack}
              className="inline-flex items-center gap-1.5 text-xs font-semibold text-gray-700 hover:text-[#741216] transition-colors"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>Quay lại danh sách</span>
            </button>
            <button
              type="button"
              onClick={handleShare}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-gray-200 bg-white text-gray-700 hover:text-[#741216] text-xs font-semibold transition-colors shadow-2xs"
            >
              <Share2 className="w-3.5 h-3.5 text-[#741216]" />
              <span>Chia sẻ</span>
            </button>
          </div>
        </div>
      </div>

      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-6 sm:py-8 space-y-8">
        {/* Top 3-block layout: Gallery (Left) | Info (Center) | Poster & CTA (Right) */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
          
          {/* 1. GALLERY (5 cols) */}
          <div className="min-w-0 space-y-3 lg:col-span-5">
            <ItemGallery
              key={item.id}
              images={galleryImages}
              itemId={item.id}
              title={item.title}
              category={categoryText}
              isFound={isFound}
            />
          </div>

          {/* 2. ITEM MAIN INFORMATION (4 cols) */}
          <div className="lg:col-span-4 space-y-5">
            {/* Category micro badge */}
            <div>
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold bg-[#FFEBEE] text-[#C62828] border border-[#FFCDD2]">
                <CategoryIcon category={categoryText} className="w-3.5 h-3.5" />
                <span>{categoryText}</span>
              </span>
            </div>

            {/* Title & Subtitle */}
            <div>
              <h1 className="text-2xl sm:text-3xl font-serif font-black text-[#741216] tracking-tight leading-snug">
                {item.title}
              </h1>
              <p className="text-xs sm:text-sm text-gray-600 mt-1 leading-relaxed">
                {item.subtitle || (item.description ? item.description.slice(0, 90) + '...' : `Ghi nhận tại ${locationText}, đồ vật trong tình trạng tốt`)}
              </p>
            </div>

            {/* Status & Views Row */}
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-xs text-gray-500 py-1 border-b border-gray-200">
              <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold bg-[#E8F5E9] text-[#2E7D32]">
                {isFound ? 'Nhặt được' : 'Đang tìm'}
              </span>
              <span>Mã bài đăng: <strong className="font-mono text-gray-700">#{item.id}</strong></span>
              <span className="flex items-center gap-1 font-mono">
                <Eye className="w-3.5 h-3.5 text-gray-400" />
                <span>{item.views || 256} lượt xem</span>
              </span>
            </div>

            {/* 6 Key Attributes Grid according to mockup */}
            <div className="grid grid-cols-1 min-[420px]:grid-cols-2 gap-4 py-2 text-xs">
              {/* 1. Time */}
              <div className="flex items-start gap-2.5">
                <div className="p-1.5 rounded-lg bg-red-50 text-[#741216] shrink-0 mt-0.5">
                  <Calendar className="w-4 h-4" />
                </div>
                <div>
                  <span className="text-gray-400 block text-[11px]">Thời gian {isFound ? 'nhặt được' : 'thất lạc'}</span>
                  <strong className="text-gray-800 font-bold block">{formatDate(item.date || item.createdAt)}</strong>
                  <span className="text-[11px] text-gray-500">({formatRelative(item.createdAt || item.date)})</span>
                </div>
              </div>

              {/* 2. Location */}
              <div className="flex items-start gap-2.5">
                <div className="p-1.5 rounded-lg bg-red-50 text-[#741216] shrink-0 mt-0.5">
                  <MapPin className="w-4 h-4" />
                </div>
                <div>
                  <span className="text-gray-400 block text-[11px]">Địa điểm {isFound ? 'nhặt được' : 'thất lạc'}</span>
                  <Link to={campusUrl} className="text-gray-800 hover:text-[#741216] font-bold inline-flex items-center gap-1 group">
                    <span>{campusLocation?.name || locationText}</span>
                    <ExternalLink className="w-3 h-3 opacity-60 group-hover:opacity-100" />
                  </Link>
                  <span className="text-[11px] text-gray-500">Trường ĐH Công nghệ Đồng Nai</span>
                </div>
              </div>

              {/* 3. Condition */}
              <div className="flex items-start gap-2.5">
                <div className="p-1.5 rounded-lg bg-red-50 text-[#741216] shrink-0 mt-0.5">
                  <Smartphone className="w-4 h-4" />
                </div>
                <div>
                  <span className="text-gray-400 block text-[11px]">Tình trạng</span>
                  <strong className="text-gray-800 font-bold block">{item.condition || 'Hoạt động tốt'}</strong>
                  <span className="text-[11px] text-gray-500">{item.brand ? `Hãng: ${item.brand}` : 'Ít trầy xước'}</span>
                </div>
              </div>

              {/* 4. Identification details */}
              <div className="flex items-start gap-2.5">
                <div className="p-1.5 rounded-lg bg-red-50 text-[#741216] shrink-0 mt-0.5">
                  <Sparkles className="w-4 h-4" />
                </div>
                <div>
                  <span className="text-gray-400 block text-[11px]">Đặc điểm nhận dạng</span>
                  <strong className="text-gray-800 font-bold block">{item.color || 'Màu sắc đặc trưng'}</strong>
                  <span className="text-[11px] text-gray-500 truncate block max-w-[130px]">{item.distinguishing || 'Có dán sticker/ốp'}</span>
                </div>
              </div>

              {/* 5. Accessories */}
              <div className="flex items-start gap-2.5">
                <div className="p-1.5 rounded-lg bg-red-50 text-[#741216] shrink-0 mt-0.5">
                  <FileText className="w-4 h-4" />
                </div>
                <div>
                  <span className="text-gray-400 block text-[11px]">Phụ kiện đi kèm</span>
                  <strong className="text-gray-800 font-bold block">Ốp lưng / bao da</strong>
                  <span className="text-[11px] text-gray-500">Không kèm bộ sạc</span>
                </div>
              </div>

              {/* 6. Campus Area */}
              <div className="flex items-start gap-2.5">
                <div className="p-1.5 rounded-lg bg-red-50 text-[#741216] shrink-0 mt-0.5">
                  <Star className="w-4 h-4" />
                </div>
                <div>
                  <span className="text-gray-400 block text-[11px]">Khu vực</span>
                  <strong className="text-gray-800 font-bold block">{locationText}</strong>
                  <span className="text-[11px] text-gray-500">DNTU - Biên Hòa, Đồng Nai</span>
                </div>
              </div>
            </div>
          </div>

          {/* 3. POSTER PROFILE & ACTION CTA (3 cols) */}
          <div className="lg:col-span-3 space-y-4">
            <div className="bg-white rounded-2xl border border-[#E8E2DD] p-5 shadow-2xs space-y-4">
              <span className="text-xs font-bold text-gray-400 uppercase tracking-wider block">Người đăng</span>
              
              <div className="flex items-center gap-3">
                <Avatar name={reporter.name} src={reporter.avatar} size="lg" />
                <div>
                  <h4 className="font-bold text-gray-900 text-sm leading-tight">{reporter.name}</h4>
                  <div className="mt-1">
                    <span className="inline-block bg-[#741216] text-white text-[10px] font-bold px-2 py-0.5 rounded-full">
                      {reporter.role || 'Sinh viên DNTU'}
                    </span>
                  </div>
                  <span className="text-[11px] text-gray-400 block mt-1">Tham gia: 03/2023</span>
                </div>
              </div>

              {/* Poster Verification & Post stats */}
              <div className="flex items-center justify-between text-xs py-2 border-y border-gray-100 text-gray-600">
                <div className="flex items-center gap-1.5">
                  <FileText className="w-3.5 h-3.5 text-gray-400" />
                  <span>12 bài đăng</span>
                </div>
                <div className="flex items-center gap-1 text-emerald-600 font-semibold">
                  <ShieldCheck className="w-4 h-4" />
                  <span>Đã xác thực</span>
                </div>
              </div>

              {/* CTA Action Buttons */}
              <div className="space-y-2.5 pt-1">
                {/* 1. Phân quyền theo người giữ: Cán bộ/Văn phòng vs Cá nhân */}
                {isMyPost ? (
                  <button
                    type="button"
                    onClick={handleManagePost}
                    className="w-full bg-[#741216] text-white py-3 rounded-xl font-bold text-sm flex items-center justify-center gap-2 hover:bg-[#8e171c] transition shadow-xs"
                  >
                    <FileText className="w-4 h-4 shrink-0" />
                    <span>Quản lý bài đăng</span>
                  </button>
                ) : isOfficeKept ? (
                  <div className="p-3 bg-[#FAF0F1] rounded-xl border border-red-100 text-xs space-y-2">
                    <div className="flex items-center gap-2 text-[#741216] font-bold">
                      <Building2 className="w-4 h-4 shrink-0" />
                      <span>Lưu giữ tại Văn phòng Lost & Found DNTU</span>
                    </div>
                    <p className="text-gray-600 text-[11px] leading-relaxed">
                      Vị trí: <strong className="text-gray-900">{item.storageLocation || 'Văn phòng Tiếp nhận Lost & Found DNTU'}</strong> (Phòng A102 - Tòa A).
                    </p>
                    <p className="text-gray-500 text-[11px]">
                      {canClaim ? <>Vui lòng mang Thẻ SV/CCCD và bấm <strong>Gửi yêu cầu nhận lại</strong> bên dưới để cán bộ phụ trách hỗ trợ đối chiếu và bàn giao.</> : 'Liên hệ Văn phòng Lost & Found để được hỗ trợ.'}
                    </p>
                  </div>
                ) : (
                  /* Đồ do cá nhân giữ -> Nút Chat riêng với người giữ đồ */
                  <button
                    type="button"
                    onClick={handleOpenChat}
                    className="w-full bg-[#741216] text-white py-3 rounded-xl font-bold text-sm flex items-center justify-center gap-2 hover:bg-[#8e171c] transition shadow-xs whitespace-nowrap"
                  >
                    <MessageCircle className="w-4 h-4 shrink-0" />
                    <span>
                      {isReturned
                        ? 'Xem trao đổi (Chỉ đọc)'
                        : isFound
                        ? 'Chat với người đang giữ đồ'
                        : 'Chat riêng với người đăng bài'}
                    </span>
                  </button>
                )}

                {/* 2. Nút xem thông tin liên hệ bảo mật (chỉ cho cá nhân) */}
                {!isMyPost && !isOfficeKept && (
                  <Button
                    type="button"
                    onClick={handleToggleContact}
                    loading={contactLoading}
                    loadingText="Đang tải liên hệ…"
                    icon={Lock}
                    variant="outline"
                    size="sm"
                    className="min-h-11 w-full"
                  >
                    <span>{showContact ? 'Ẩn thông tin liên hệ' : 'Xem thông tin liên hệ (Đã bảo vệ)'}</span>
                  </Button>
                )}

                {contactError && !showContact && !isMyPost && !isOfficeKept && (
                  <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700">
                    {contactError}
                  </p>
                )}

                {/* Show contact information if toggled */}
                {showContact && fullContact && !isMyPost && !isOfficeKept && (
                  <div className="p-3 bg-gray-50 rounded-xl border border-gray-200 text-xs space-y-2 animate-fadeIn">
                    {fullContact.phone && (
                      <div className="flex min-w-0 items-center gap-2 text-gray-700">
                        <Phone className="h-3.5 w-3.5 shrink-0 text-[#741216]" aria-hidden="true" />
                        <span className="min-w-0">SĐT: <a className="break-all font-bold text-[#741216] hover:underline" href={`tel:${fullContact.phone.replace(/[^\d+]/g, '')}`}>{fullContact.phone}</a></span>
                      </div>
                    )}
                    {fullContact.email && (
                      <div className="flex min-w-0 items-center gap-2 text-gray-700">
                        <Mail className="h-3.5 w-3.5 shrink-0 text-[#741216]" aria-hidden="true" />
                        <span className="min-w-0">Email: <a className="break-all font-bold text-[#741216] hover:underline" href={`mailto:${fullContact.email}`}>{fullContact.email}</a></span>
                      </div>
                    )}
                    <p className="text-[10px] text-gray-500 italic pt-1 border-t border-gray-200">
                      Nhằm phòng ngừa giả mạo, khuyến nghị trao đổi qua hệ thống Chat UniFind để bảo đảm an toàn.
                    </p>
                  </div>
                )}

                {/* 3. Claim Request Button (for FOUND) or Found Report (for LOST) */}
                {canClaim && (
                  <button
                    type="button"
                    onClick={handleOpenClaim}
                    className="w-full bg-[#FAF0F1] hover:bg-[#F5E2E4] text-[#741216] py-2.5 rounded-xl font-bold text-xs sm:text-sm flex items-center justify-center gap-2 transition"
                  >
                    <Send className="w-3.5 h-3.5" />
                    <span>Gửi yêu cầu nhận lại</span>
                  </button>
                )}
                {!isMyPost && !isFound && itemAvailable && (
                  <button
                    type="button"
                    onClick={() => setShowFoundModal(true)}
                    className="w-full bg-amber-500 hover:bg-amber-600 text-white py-2.5 rounded-xl font-bold text-xs sm:text-sm flex items-center justify-center gap-2 transition shadow-xs"
                  >
                    <span>Tôi đã tìm thấy vật này</span>
                  </button>
                )}

                {/* 4. Bookmark button */}
                <SaveItemButton itemId={item.id} variant="detail" />
              </div>

              {/* Safety notice box */}
              <div className="pt-3 border-t border-gray-100 flex items-start gap-2.5 text-xs text-gray-600">
                <ShieldAlert className="w-4 h-4 text-[#741216] shrink-0 mt-0.5" />
                <div className="space-y-1">
                  <strong className="text-gray-900 block font-bold">An toàn là trên hết</strong>
                  <p className="text-[11px] text-gray-500 leading-relaxed">
                    Chỉ liên hệ qua hệ thống UniFind. Tuyệt đối không chia sẻ thông tin cá nhân nhạy cảm.
                  </p>
                  <Link to="/guidelines" className="inline-block text-[11px] font-bold text-[#741216] hover:underline">
                    Xem hướng dẫn an toàn →
                  </Link>
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* Middle Section: Detailed Description & Map Location side by side */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-8 items-stretch">
          
          {/* Detailed Description Card */}
          <div className="bg-white rounded-2xl border border-[#E8E2DD] p-4 sm:p-6 shadow-2xs flex flex-col justify-between relative overflow-hidden">
            <div>
              <div className="flex items-center gap-2 pb-3 mb-3 border-b border-gray-100">
                <FileText className="w-4 h-4 text-[#741216]" />
                <h3 className="font-bold text-gray-900 text-base">Mô tả chi tiết</h3>
              </div>
              <p className="text-sm text-gray-700 leading-relaxed whitespace-pre-line">
                {item.description || 
                  `Mình nhặt được chiếc ${item.title} tại ${locationText} vào khoảng ${formatDate(item.date || item.createdAt)}. Đồ vật còn nguyên vẹn, đang được hỗ trợ giữ gìn cẩn thận. Mình đăng lên đây để tìm lại cho bạn chủ nhân. Nếu bạn là người đánh mất hoặc biết ai đang tìm, vui lòng liên hệ để xác minh và nhận lại. Cảm ơn!`}
              </p>
            </div>

          </div>

          {/* Location Map Preview Card */}
          <div className="bg-white rounded-2xl border border-[#E8E2DD] p-4 sm:p-6 shadow-2xs space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-gray-100">
              <div className="flex items-center gap-2">
                <MapPin className="w-4 h-4 text-[#741216]" />
                <h3 className="font-bold text-gray-900 text-base">Vị trí {isFound ? 'nhặt được' : 'thất lạc'}</h3>
              </div>
              <Link to={campusUrl} className="text-xs font-bold text-[#741216] hover:underline flex items-center gap-1">
                <span>Xem trên bản đồ</span>
                <ExternalLink className="w-3 h-3" />
              </Link>
            </div>

            {/* Map visual and photo illustration container */}
            <div className="grid grid-cols-1 sm:grid-cols-12 gap-3 items-center">
              <div className="sm:col-span-8 bg-[#FAF8F5] border border-gray-200 rounded-xl p-4 flex items-center gap-3">
                <div className="w-10 h-10 rounded-full bg-red-100 text-[#741216] flex items-center justify-center shrink-0">
                  <MapPin className="w-5 h-5" />
                </div>
                <div>
                   <Link to={campusUrl} className="text-sm font-bold text-gray-900 hover:text-[#741216] inline-flex items-center gap-1">
                     {campusLocation?.name || locationText}
                     <ExternalLink className="w-3 h-3" />
                   </Link>
                  <span className="text-xs text-gray-500">DNTU - Trảng Bom, TP. Biên Hòa, Đồng Nai</span>
                </div>
              </div>

              {/* Campus Photo */}
              <div className="sm:col-span-4 h-24 rounded-xl overflow-hidden border border-gray-200 shadow-2xs">
                <img
                   src={campusPhoto}
                   alt={campusLocation?.name || 'DNTU Campus'}
                  className="w-full h-full object-cover"
                />
              </div>
            </div>
          </div>
        </div>

        {/* Bottom Section: Related Items & Promo Banner */}
        <div className="pt-4 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Heart className="w-4 h-4 text-[#741216]" />
              <h2 className="text-lg font-bold text-gray-900">Có thể bạn cũng quan tâm</h2>
            </div>
            <Link to="/search" className="text-xs font-bold text-[#741216] hover:underline flex items-center gap-1">
              <span>Xem thêm</span>
              <ChevronRight className="w-3.5 h-3.5" />
            </Link>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-5 gap-5">
            {similarItems?.map(simItem => (
              <ItemCard
                key={simItem.id}
                item={simItem}
                onClick={handleSimilarItemClick}
              />
            ))}

            {/* Promo banner on right matching mockup */}
            <div className="relative rounded-2xl overflow-hidden bg-[#741216] text-white p-5 flex flex-col justify-between shadow-sm min-h-[220px]">
              <div 
                className="absolute inset-0 bg-cover bg-center opacity-30 mix-blend-overlay"
                style={{ backgroundImage: `url('/DNTU_Web_Asset_Kit/asset/01_event_entertainment_center.jpg')` }}
              />
              <div className="relative z-10 space-y-2">
                <h3 className="font-serif font-bold text-lg leading-snug">
                  Cùng nhau tạo nên một DNTU tử tế hơn
                </h3>
                <button
                  type="button"
                  onClick={() => navigate('/report-lost')}
                  className="inline-flex items-center px-4 py-2 rounded-xl bg-white text-[#741216] font-bold text-xs hover:bg-gray-100 transition shadow-sm mt-2"
                >
                  Đăng tin ngay →
                </button>
              </div>

              <div className="relative z-10 text-right pt-4">
                <span className="font-['Caveat'] text-2xl text-white/95 leading-none">
                  Kết nối<br />Lan tỏa tử tế ♡
                </span>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* CLAIM MODAL */}
      <Modal 
        isOpen={showClaimModal}
        onClose={() => setShowClaimModal(false)}
        closeDisabled={submittingClaim}
        title="Gửi yêu cầu nhận lại vật phẩm"
      >
        <form className="space-y-4 pt-1" onSubmit={handleClaimSubmit}>
          <div className="p-3 bg-red-50 border border-red-100 rounded-xl flex items-center gap-3">
            <div className="w-12 h-12 rounded-lg bg-red-100 shrink-0 overflow-hidden flex items-center justify-center">
              {hasImages ? (
                <img src={item.images[0]} alt="" className="w-full h-full object-cover" />
              ) : (
                <div className="w-full h-full flex items-center justify-center text-[#741216]">
                  <CategoryIcon category={categoryText} className="w-6 h-6" />
                </div>
              )}
            </div>
            <div>
              <h4 className="font-semibold text-sm text-gray-900 truncate max-w-xs">{item.title}</h4>
              <p className="text-xs text-gray-500">{categoryText} • {locationText}</p>
            </div>
          </div>

          <Textarea 
            label="Lý do nhận đồ *"
            placeholder="Giải thích vì sao bạn là chủ sở hữu của vật phẩm này..."
            value={claimReason}
            onChange={e => setClaimReason(e.target.value)}
            rows={3}
            disabled={submittingClaim}
            required
          />

          <Textarea
            label="Bằng chứng / Đặc điểm nhận dạng chỉ chủ sở hữu biết *"
            placeholder="Ví dụ: Vết xước ở góc dưới, hình nền hoặc số sê-ri. Không chia sẻ mật khẩu."
            value={claimEvidence}
            onChange={e => setClaimEvidence(e.target.value)}
            rows={3}
            disabled={submittingClaim}
            required
          />

          <div>
            <label htmlFor="claim-image" className="block text-xs font-medium text-gray-700 mb-1">
              Ảnh minh chứng quyền sở hữu (không bắt buộc)
            </label>
            <input
              id="claim-image"
              type="file"
              accept={IMAGE_ACCEPT}
              disabled={submittingClaim}
              aria-describedby="claim-image-hint"
              onChange={e => {
                const file = e.target.files?.[0];
                if (file) setClaimImage({ file });
                setClaimError('');
                e.target.value = '';
              }}
              className="w-full px-3 py-2 text-xs border border-gray-200 rounded-xl focus:outline-none focus:ring-1 focus:ring-[#741216]"
            />
            <p id="claim-image-hint" className="mt-1 text-xs text-gray-500">Chọn một ảnh tối đa 10 MB để tải riêng tư lên UniFind. Không hỗ trợ liên kết ảnh bên ngoài.</p>
            {claimImage && (
              <div className="mt-1 flex items-center gap-2 text-xs">
                <span className="min-w-0 break-all">{claimImage.file.name}</span>
                <Button type="button" size="sm" variant="ghost" disabled={submittingClaim} onClick={() => {
                  setClaimImage(null);
                  setClaimError('');
                }}>Bỏ ảnh</Button>
              </div>
            )}
          </div>

          {claimError && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700">{claimError}</p>}
          <div className="flex flex-col-reverse gap-2 pt-3 border-t border-gray-100 min-[360px]:flex-row min-[360px]:justify-end min-[360px]:gap-3">
            <Button type="button" variant="ghost" disabled={submittingClaim} className="min-h-11 w-full min-[360px]:w-auto" onClick={() => setShowClaimModal(false)}>
              Hủy bỏ
            </Button>
            <Button
              type="submit"
              loading={submittingClaim}
              loadingText="Đang gửi…"
              className="min-h-11 w-full bg-[#741216] hover:bg-[#8e171c] text-white min-[360px]:w-auto"
            >
              Gửi yêu cầu
            </Button>
          </div>
        </form>
      </Modal>

      {/* REPORT FOUND MODAL (For LOST items) */}
      <Modal
        isOpen={showFoundModal}
        onClose={() => setShowFoundModal(false)}
        title="Thông báo bạn đã tìm thấy vật này"
      >
        <div className="space-y-4 pt-1">
          <p className="text-sm text-gray-600">
            UniFind chưa hỗ trợ gửi thông báo tìm thấy trực tiếp từ bài này. Bạn có thể nhắn riêng cho người đăng hoặc tạo một bài đăng nhặt được đồ riêng.
          </p>
          <div className="flex flex-col-reverse flex-wrap gap-2 pt-3 border-t border-gray-100 min-[360px]:flex-row min-[360px]:justify-end min-[360px]:gap-3">
            <Button type="button" variant="ghost" className="min-h-11 w-full min-[360px]:w-auto" onClick={() => setShowFoundModal(false)}>
              Hủy
            </Button>
            {ownerId && (
              <Button type="button" variant="outline" className="min-h-11 w-full min-[360px]:w-auto" onClick={() => {
                setShowFoundModal(false);
                handleOpenChat();
              }}>
                Nhắn người đăng
              </Button>
            )}
            <Button
              type="button"
              onClick={() => navigate('/report-found')}
              className="min-h-11 w-full bg-amber-600 hover:bg-amber-700 text-white min-[360px]:w-auto"
            >
              Đăng tin nhặt được
            </Button>
          </div>
        </div>
      </Modal>

      {/* REPORT POST MODAL */}
      <ReportModal
        isOpen={showReportModal}
        onClose={() => setShowReportModal(false)}
        postId={item.id}
        postTitle={item.title}
      />

      {/* DIRECT ITEM CHAT MODAL */}
      <ItemChatModal
        isOpen={showChatModal}
        onClose={() => setShowChatModal(false)}
        item={item}
        currentUser={user}
        recipientUser={{
          id: ownerId,
          name: reporter.name || 'Người dùng DNTU',
          avatar: reporter.avatar || '',
          role: reporter.role || (isOfficeKept ? 'Cán bộ Lost & Found DNTU' : 'Sinh viên DNTU')
        }}
      />
    </div>
  );
}
