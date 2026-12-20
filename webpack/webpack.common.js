/* eslint-disable @typescript-eslint/no-var-requires */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const webpack = require("webpack");
const path = require('path');
const CopyPlugin = require('copy-webpack-plugin');
const BuildManifest = require('./webpack.manifest');
const srcDir = '../src/';
const fs = require("fs");
const ForkTsCheckerWebpackPlugin = require('fork-ts-checker-webpack-plugin');
const configDiffPlugin = require('./configDiffPlugin');
const { minifyCss } = require('./minifyCss');

const esModuleCompilerOptions = {
    module: "ESNext",
    moduleResolution: "node",
};

const htmlPageEntries = new Set(["popup", "options", "contributions", "wrapped"]);

const edgeLanguages = [
    "de",
    "en",
    "es",
    "fr",
    "pl",
    "pt_BR",
    "ro",
    "ru",
    "sk",
    "sv",
    "tr",
    "uk",
    "zh_CN"
];

module.exports = env => {
    const browserName = (env.browser || "chrome").toLowerCase();
    const LOCAL_AI_TARGETS = {
        chrome: { host: "offscreen", wasmAllowed: true },
        chromium: { host: "offscreen", wasmAllowed: true },
        edge: { host: "offscreen", wasmAllowed: true },
        firefox: { host: "inline-worker", wasmAllowed: false },
        safari: { host: "inline-worker", wasmAllowed: false },
    };
    const localAiTarget = LOCAL_AI_TARGETS[browserName] ?? null;
    const localAiSupported = Boolean(localAiTarget);
    const useOffscreenHost = localAiTarget?.host === "offscreen";

    const nestedOrtDist = path.resolve(
        __dirname,
        "../node_modules/@huggingface/transformers/node_modules/onnxruntime-web/dist"
    );
    const rootOrtDist = path.resolve(__dirname, "../node_modules/onnxruntime-web/dist");
    const ortDistDir = localAiSupported
        ? (fs.existsSync(nestedOrtDist) ? nestedOrtDist : rootOrtDist)
        : null;

    class CleanStaleTargetArtifacts {
        apply(compiler) {
            compiler.hooks.afterEmit.tap('CleanStaleTargetArtifacts', () => {
                const distRoot = path.resolve(__dirname, '../dist');
                if (!useOffscreenHost) {
                    fs.rmSync(path.join(distRoot, 'offscreen.html'), { force: true });
                    fs.rmSync(path.join(distRoot, 'js/offscreen.js'), { force: true });
                }
                if (!localAiSupported) {
                    fs.rmSync(path.join(distRoot, 'ort'), { recursive: true, force: true });
                    fs.rmSync(path.join(distRoot, 'js/aiInferenceWorker.js'), { force: true });
                    fs.rmSync(path.join(distRoot, 'js/content-douyin.js'), { force: true });
                    fs.rmSync(path.join(distRoot, 'js/document-douyin.js'), { force: true });
                }
            });
        }
    }

    const ortPatterns = localAiSupported && ortDistDir
        ? [
            {
                from: path.join(ortDistDir, 'ort-wasm-simd-threaded.asyncify.mjs'),
                to: '../ort/ort-wasm-simd-threaded.asyncify.mjs',
            },
            {
                from: path.join(ortDistDir, 'ort-wasm-simd-threaded.asyncify.wasm'),
                to: '../ort/ort-wasm-simd-threaded.asyncify.wasm',
            },
        ]
        : [];

    return {
        entry: {
            contributions: path.join(__dirname, srcDir + "contributions/index.tsx"),
            wrapped: path.join(__dirname, srcDir + "wrapped/index.tsx"),
            popup: path.join(__dirname, srcDir + 'popup/popupRender.tsx'),
            background: path.join(__dirname, srcDir + 'background.ts'),
            content: path.join(__dirname, srcDir + 'content.ts'),
            options: path.join(__dirname, srcDir + 'options.ts'),
            help: path.join(__dirname, srcDir + 'help.ts'),
            document: path.join(__dirname, srcDir + 'document/document.ts'),
            ...(useOffscreenHost ? { offscreen: path.join(__dirname, srcDir + 'ai/offscreen/offscreen.ts') } : {}),
            ...(localAiSupported ? {
                aiInferenceWorker: path.join(__dirname, srcDir + 'ai/offscreen/inference.worker.ts'),
                "content-douyin": path.join(__dirname, srcDir + 'content/douyinAdapter.ts'),
                "document-douyin": path.join(__dirname, srcDir + 'document/douyinDocument.ts'),
            } : {}),
        },
        output: {
            path: path.join(__dirname, '../dist/js'),
            filename: '[name].js',
            chunkFilename: '[name].js',
            environment: {
                globalThis: true,
            },
        },
        optimization: {
            splitChunks: {
                minSize: 0,
                cacheGroups: {
                    default: false,
                    defaultVendors: false,
                    vendorReact: {
                        name: 'vendor-react',
                        test: /[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/,
                        chunks: chunk => htmlPageEntries.has(chunk.name),
                        priority: 20,
                        enforce: true,
                    },
                    commonPages: {
                        name: 'common-pages',
                        minChunks: 2,
                        chunks: chunk => htmlPageEntries.has(chunk.name),
                        priority: 10,
                        reuseExistingChunk: true,
                        enforce: true,
                    },
                },
            },
        },
        module: {
            rules: [
                {
                    test: /\.tsx?$/,
                    loader: 'ts-loader',
                    exclude: /node_modules/,
                    resourceQuery: { not: [/raw/] },
                    options: {
                        // disable type checker for user in fork plugin
                        transpileOnly: true,
                        configFile: env.mode === "production" ? "tsconfig-production.json" : "tsconfig.json",
                        // Emit ES modules so webpack can tree-shake unused exports.
                        // tsconfig.json stays on CommonJS for ts-jest.
                        compilerOptions: esModuleCompilerOptions
                    }
                },
                {
                    test: /@huggingface[\\/]transformers[\\/]dist[\\/]transformers(\.web)?\.js$/,
                    use: [path.join(__dirname, 'stripCdnLoader.js')],
                },
                {
                    // Prevent Webpack from emitting duplicate 26MB ORT wasm/mjs copies into dist/js/;
                    // explicit files live in dist/ort/ and are passed via env.backends.onnx.wasm.wasmPaths.
                    test: /node_modules[\\/].*onnxruntime-web[\\/]/,
                    parser: {
                        url: false,
                    },
                },
            ]
        },
        resolve: {
            extensions: ['.ts', '.tsx', '.js'],
            symlinks: false
        },
        plugins: [
            new CleanStaleTargetArtifacts(),
            // fork TS checker
            new ForkTsCheckerWebpackPlugin(),
            // exclude locale files in moment
            new CopyPlugin({
                patterns: [
                    {
                        from: '.',
                        to: '../',
                        globOptions: {
                            ignore: useOffscreenHost
                                ? ['manifest.json', '**/.git/**', '**/crowdin.yml']
                                : ['manifest.json', 'offscreen.html', '**/.git/**', '**/crowdin.yml'],
                        },
                        context: './public',
                        filter: async (path) => {
                            if (env.browser.toLowerCase() !== "safari"
                                && /(\/|\\)icons(\/|\\)IconSponsorBlocker(512|1024)px\.png$/.test(path)) {
                                return false;
                            }

                            if (path.match(/(\/|\\)_locales(\/|\\).+/)) {
                                if (env.browser.toLowerCase() === "edge"
                                    && !edgeLanguages.includes(path.match(/(?<=\/_locales\/)[^/]+(?=\/[^/]+$)/)[0])) {
                                    return false;
                                }

                                const data = await fs.promises.readFile(path);
                                const parsed = JSON.parse(data.toString());

                                return parsed.fullName && parsed.Description;
                            } else {
                                return true;
                            }
                        },
                        transform(content, path) {
                            if (path.match(/(\/|\\)_locales(\/|\\).+/)) {
                                const parsed = JSON.parse(content.toString());
                                if (env.browser.toLowerCase() === "safari") {
                                    parsed.fullName.message = parsed.fullName.message.match(/^.+(?= [-–])/)?.[0] || parsed.fullName.message;
                                    if (parsed.fullName.message.length > 50) {
                                        parsed.fullName.message = parsed.fullName.message.slice(0, 47) + "...";
                                    }

                                    parsed.Description.message = parsed.Description.message.match(/^.+(?=\. )/)?.[0] || parsed.Description.message;
                                    if (parsed.Description.message.length > 80) {
                                        parsed.Description.message = parsed.Description.message.slice(0, 77) + "...";
                                    }
                                }

                                if (env.browser.toLowerCase() === "edge") {
                                    parsed.Description.message = parsed.Description.message.match(/^.+(?=\. )/)?.[0] || parsed.Description.message;
                                    if (parsed.Description.message.length > 132) {
                                        parsed.Description.message = parsed.Description.message.slice(0, 129) + "...";
                                    }
                                }

                                for (const entry of Object.values(parsed)) {
                                    if (entry && typeof entry === "object") {
                                        delete entry.description;
                                        if (entry.placeholders && typeof entry.placeholders === "object") {
                                            for (const placeholder of Object.values(entry.placeholders)) {
                                                if (placeholder && typeof placeholder === "object") {
                                                    delete placeholder.example;
                                                }
                                            }
                                        }
                                    }
                                }

                                return Buffer.from(JSON.stringify(parsed));
                            }

                            if (env.mode === "production" && /\.css$/i.test(path)) {
                                return Buffer.from(minifyCss(content.toString("utf8")), "utf8");
                            }

                            return content;
                        }
                    },
                    ...ortPatterns,
                ]
            }),
            new webpack.DefinePlugin({
                __STORE_BUILD__: JSON.stringify(Boolean(env.store)),
                __BROWSER_TARGET__: JSON.stringify(browserName),
                __BSB_LOCAL_AI_SUPPORTED__: JSON.stringify(localAiSupported),
                __BSB_LOCAL_AI_HOST__: JSON.stringify(localAiTarget ? localAiTarget.host : null),
                __BSB_LOCAL_AI_WASM_ALLOWED__: JSON.stringify(Boolean(localAiTarget?.wasmAllowed)),
                __BSB_ORT_ASSETS__: JSON.stringify(
                    localAiSupported
                        ? {
                            mjs: "ort/ort-wasm-simd-threaded.asyncify.mjs",
                            wasm: "ort/ort-wasm-simd-threaded.asyncify.wasm",
                        }
                        : null
                ),
                __BSB_LOCAL_AI_MOCK_HOST__: JSON.stringify(env.mode === "development"),
            }),
            new BuildManifest({
                browser: env.browser,
                pretty: env.mode === "production",
                stream: env.stream,
                store: Boolean(env.store),
            }),
            new configDiffPlugin()
        ]
    };
};
