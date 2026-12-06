import { useLayoutEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { prepareChatImage } from '../utils/chatImage';

export function useChatImage(threadKey) {
  const [attachment, setAttachment] = useState(null);
  const generation = useRef(0);
  useLayoutEffect(() => () => { generation.current += 1; }, [threadKey]);

  const current = attachment?.key === threadKey ? attachment : null;
  function clearImage() {
    generation.current += 1;
    setAttachment(null);
  }

  async function handleImagePick(event) {
    const file = event.target.files?.[0];
    if (!file) return;
    event.target.value = '';
    const request = ++generation.current;
    setAttachment({ key: threadKey, preparing: true });
    try {
      const image = await prepareChatImage(file);
      if (request === generation.current) setAttachment({ key: threadKey, image });
    } catch (error) {
      if (request !== generation.current) return;
      toast.error(error.message || 'Không thể xử lý ảnh đã chọn.');
      setAttachment(null);
    }
  }

  return { image: current?.image ?? null, preparingImage: Boolean(current?.preparing), clearImage, handleImagePick };
}
