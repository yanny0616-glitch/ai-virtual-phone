const CHAT_PHOTO_LONG_EDGE = 1280;
const CHAT_PHOTO_SHORT_EDGE = 1080;
const CHAT_PHOTO_MAX_EDGE = 6000;
const CHAT_PHOTO_KEEP_BYTES = 300 * 1024;

/** 聊天照片的目标尺寸：普通照片约 1440×1080；长截图按宽度收，不按长边硬压，否则字会糊。 */
export function fitChatPhotoSize(width: number, height: number): { width: number; height: number } {
    const long = Math.max(width, height);
    const short = Math.min(width, height);
    const scale = Math.min(
        1,
        Math.max(CHAT_PHOTO_LONG_EDGE / long, CHAT_PHOTO_SHORT_EDGE / short),
        CHAT_PHOTO_MAX_EDGE / long,
    );
    return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

function readBlobAsDataUrl(blob: Blob): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(reader.error ?? new Error("图片读取失败"));
        reader.readAsDataURL(blob);
    });
}

/** GIF / SVG，以及带动画的 WebP、PNG：画到 canvas 上只剩一帧，必须原样保留 */
async function mustKeepOriginal(file: Blob): Promise<boolean> {
    if (/^image\/(?:gif|svg)/i.test(file.type)) return true;
    const head = new TextDecoder("latin1").decode(await file.slice(0, 4096).arrayBuffer());
    return head.startsWith("GIF8") || (head.startsWith("RIFF") && head.includes("ANIM")) || head.includes("acTL");
}

function hasTransparency(image: HTMLImageElement): boolean {
    const canvas = document.createElement("canvas");
    canvas.width = 64;
    canvas.height = 64;
    const context = canvas.getContext("2d");
    if (!context) return true;
    context.drawImage(image, 0, 0, 64, 64);
    const { data } = context.getImageData(0, 0, 64, 64);
    for (let i = 3; i < data.length; i += 4) if (data[i] < 250) return true;
    return false;
}

/**
 * 发到聊天里的照片：先压到看得清的大小再存。
 * 原图动辄几 MB，会原样写进消息库，每次启动还要全部读进内存。
 * 解不开的格式、压完反而更大的，都用原图。
 */
export async function chatPhotoToDataUrl(file: Blob): Promise<string> {
    const original = await readBlobAsDataUrl(file);
    try {
        if (await mustKeepOriginal(file)) return original;
        const image = await new Promise<HTMLImageElement>((resolve, reject) => {
            const img = new Image();
            img.onload = () => resolve(img);
            img.onerror = () => reject(new Error("图片解码失败"));
            img.src = original;
        });
        const target = fitChatPhotoSize(image.naturalWidth, image.naturalHeight);
        if (target.width === image.naturalWidth && file.size <= CHAT_PHOTO_KEEP_BYTES) return original;
        const canvas = document.createElement("canvas");
        canvas.width = target.width;
        canvas.height = target.height;
        const context = canvas.getContext("2d");
        if (!context) return original;
        context.drawImage(image, 0, 0, target.width, target.height);
        const type = !/^image\/jpe?g$/i.test(file.type) && hasTransparency(image) ? "image/png" : "image/jpeg";
        const encoded = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, type, 0.82));
        return encoded && encoded.size < file.size ? await readBlobAsDataUrl(encoded) : original;
    } catch {
        return original;
    }
}

/** 把图片文件缩到 maxSize 以内并转成 webp data URL（头像等小图用，不走 IndexedDB）。 */
export function imageFileToDataUrl(file: File, maxSize = 400, quality = 0.8): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
            const img = new Image();
            img.onload = () => {
                const canvas = document.createElement("canvas");
                const scale = Math.min(maxSize / img.width, maxSize / img.height, 1);
                canvas.width = img.width * scale;
                canvas.height = img.height * scale;
                const ctx = canvas.getContext("2d")!;
                ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
                resolve(canvas.toDataURL("image/webp", quality));
            };
            img.onerror = reject;
            img.src = reader.result as string;
        };
        reader.onerror = reject;
        reader.readAsDataURL(file);
    });
}
