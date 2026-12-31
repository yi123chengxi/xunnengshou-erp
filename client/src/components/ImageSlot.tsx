import React, { useState } from 'react';
import { Button, Upload, message, Image as AntdImage, Spin } from 'antd';
import { PlusOutlined, DeleteOutlined, SnippetsOutlined } from '@ant-design/icons';
import { compressImageFile } from '../utils/imageCompress';
import { absoluteImageUrl, attachImageToRecord } from '../utils/imageSpace';
import { readClipboardImage, clipboardImageFailureText } from '../utils/clipboard';

export interface ImageSlotUploadOptions {
  module: string;
  moduleLabel?: string;
  childKey?: string;
  childLabel?: string;
  recordKey: string;
  recordName?: string;
  field?: string;
  folder?: string;
  tags?: string[];
}

/**
 * 通用单图上传槽：点击/粘贴上传，自动压缩，点击缩略图放大预览，角标删除；
 * 槽内自带"粘贴"按键（读取剪切板图片），PNG 透明通道由压缩管线保留
 * value 为 base64 dataURL 字符串
 */
const ImageSlot: React.FC<{
  value?: string;
  onChange?: (v: string) => void;
  size?: number;
  tip?: string;
  upload?: ImageSlotUploadOptions;
}> = ({ value, onChange, size = 72, tip, upload }) => {
  const [prev, setPrev] = useState(false);
  const [uploading, setUploading] = useState(false);

  const handleFile = async (file: File | Blob): Promise<boolean> => {
    setUploading(true);
    try {
      if (upload) {
        const source = file instanceof File
          ? file
          : new File([file], `图片-${Date.now()}.${file.type === 'image/png' ? 'png' : 'jpg'}`, { type: file.type || 'image/jpeg' });
        const asset = await attachImageToRecord(source, {
          ...upload,
          tags: upload.tags || ['业务图片'],
          folder: upload.folder || upload.moduleLabel || upload.module,
          public: false,
        });
        if (!asset.url) throw new Error('图片空间未返回地址');
        onChange?.(asset.url);
        message.success('图片已上传图片空间');
        return true;
      }
      const url = await compressImageFile(file);
      onChange?.(url);
      return true;
    } catch (err: any) {
      message.error(upload ? `图片上传失败：${String(err?.message || '请检查网络后重试')}` : '图片读取失败');
      return false;
    } finally {
      setUploading(false);
    }
  };

  // 槽内粘贴按键：优先 Clipboard API；http 部署下浏览器禁止读取，提示改用 Ctrl+V（容器已带 onPaste）
  const pasteFromClipboard = async (e?: React.MouseEvent) => {
    e?.stopPropagation();
    e?.preventDefault();
    const res = await readClipboardImage();
    if (!res.ok) { message.warning(clipboardImageFailureText(res.reason)); return; }
    const ok = await handleFile(res.blob);
    if (ok && !upload) message.success('已粘贴剪切板图片');
  };

  // 剪切板粘贴：容器可聚焦（tabIndex），Ctrl+V 读取剪贴板图片
  const handlePaste = (e: React.ClipboardEvent) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (let i = 0; i < items.length; i++) {
      const t = items[i].type || '';
      if (t.startsWith('image/')) {
        const f = items[i].getAsFile();
        if (f) { e.preventDefault(); handleFile(f); }
        return;
      }
    }
  };

  return (
    <div tabIndex={0} onPaste={handlePaste} title={'点击上传；也可点槽内“粘贴”按键或点选后 Ctrl+V 粘贴剪切板图片'}
      style={{ display: 'inline-block', outline: 'none', borderRadius: 6 }}>
      {value ? (
        <div style={{ position: 'relative', width: size, height: size }}>
          <AntdImage src={absoluteImageUrl(value)} width={size} height={size} style={{ objectFit: 'cover', borderRadius: 6, border: '1px solid #eee' }}
            preview={{ visible: prev, onVisibleChange: setPrev }} />
          <Button size="small" type="text" danger icon={<DeleteOutlined />}
            style={{ position: 'absolute', top: -8, right: -8, background: '#fff', borderRadius: '50%', boxShadow: '0 1px 4px rgba(0,0,0,.2)' }}
            onClick={(e) => { e.stopPropagation(); onChange?.(''); }} />
          <Button size="small" type="text" icon={<SnippetsOutlined />} title="粘贴剪切板图片替换"
            style={{ position: 'absolute', bottom: -8, right: -8, background: '#fff', borderRadius: '50%', boxShadow: '0 1px 4px rgba(0,0,0,.2)' }}
            onClick={pasteFromClipboard} />
        </div>
      ) : (
        <Upload accept="image/*" showUploadList={false} disabled={uploading} beforeUpload={(f) => { void handleFile(f); return false; }}>
          <div style={{ width: size, height: size, border: '1px dashed #d9d9d9', borderRadius: 6, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', color: '#999', fontSize: 12 }}>
            {uploading ? <Spin size="small" /> : <PlusOutlined />}
            <span style={{ marginTop: 2 }}>{uploading ? '上传中' : (tip || '上传')}</span>
            <Button size="small" type="link" style={{ fontSize: 11, padding: 0, height: 'auto', marginTop: 2 }}
              onClick={pasteFromClipboard}>粘贴</Button>
          </div>
        </Upload>
      )}
    </div>
  );
};

export default ImageSlot;
