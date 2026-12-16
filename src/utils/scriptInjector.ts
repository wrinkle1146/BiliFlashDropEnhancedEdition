export function injectScript(srcUrl: string): void {
    const docScript = document.createElement("script");
    docScript.id = "sponsorblock-document-script";
    docScript.src = srcUrl;
    docScript.async = false;

    const head = document.head || document.documentElement;
    const existingScript = document.getElementById("sponsorblock-document-script");
    if (head && !existingScript) {
        head.appendChild(docScript);
    }
}
