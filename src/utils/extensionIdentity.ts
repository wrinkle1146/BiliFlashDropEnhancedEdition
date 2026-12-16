const EXTENSION_VERSION_SUFFIX = "-ee";

/** 发往 SponsorBlock 服务器的版本标识，带 fork 后缀。 */
export function extensionVersion(): string {
    return `${chrome.runtime.getManifest().version}${EXTENSION_VERSION_SUFFIX}`;
}

/** 请求体 userAgent 字段使用的客户端标识。 */
export function extensionUserAgent(): string {
    return `${chrome.runtime.id}/v${extensionVersion()}`;
}
