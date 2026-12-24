import { Plugin, Notice, Modal, requestUrl, PluginSettingTab, App, Setting, WorkspaceLeaf, TFile } from "obsidian";

interface XHSImporterSettings {
	defaultFolder: string;
	categories: string[]; // User-defined categories, excluding "其他"
	lastCategory: string;
	downloadMedia: boolean;
}

const DEFAULT_SETTINGS: XHSImporterSettings = {
	defaultFolder: "XHS Notes",
	categories: ["美食", "旅行", "娱乐", "知识", "工作", "情感", "个人成长", "优惠", "搞笑", "育儿"], // Removed "Others"
	lastCategory: "",
	downloadMedia: false,
};

// Note data in one shape, whichever page layout it came from
interface XHSNote {
	title: string;
	content: string;
	images: string[];
	videoUrl: string | null;
	isVideo: boolean;
}

// Why a page gave no note. The code is shown to the user so a bug report says which case it was.
type FailureCode = "XHS-FORMAT" | "XHS-LOGIN" | "XHS-UNAVAILABLE" | "XHS-NO-DATA" | "XHS-NETWORK";

const FAILURE_MESSAGES: Record<FailureCode, string> = {
	"XHS-FORMAT": "小红书的页面格式改了，插件读不懂，请到 GitHub 回报这段讯息。 / Xiaohongshu changed its page format; please report this message on GitHub.",
	"XHS-LOGIN": "小红书要求登录或验证，没有给出笔记内容，请稍后再试。 / Xiaohongshu asked for a login or verification; please try again later.",
	"XHS-UNAVAILABLE": "小红书没有给出这篇笔记：可能已删除、设为私密、链接过期，或你的网络被限制。请重新复制分享链接再试。 / Xiaohongshu did not return this note: it may be deleted, private, an expired link, or restricted on your network. Copy a fresh share link and try again.",
	"XHS-NO-DATA": "小红书返回的页面里没有笔记资料，请稍后再试；一直这样的话请到 GitHub 回报。 / The page came back without note data; try again later, and report it on GitHub if it persists.",
	"XHS-NETWORK": "连接不到小红书，请检查网络。 / Could not reach Xiaohongshu; please check your connection.",
};

// Most useful reason first, for when the two attempts fail differently
const FAILURE_PRIORITY: FailureCode[] = ["XHS-FORMAT", "XHS-LOGIN", "XHS-UNAVAILABLE", "XHS-NO-DATA", "XHS-NETWORK"];

class XHSImportError extends Error {
	constructor(public code: FailureCode, public detail: string) {
		super(`${FAILURE_MESSAGES[code]} [${code}] ${detail}`);
	}
}

// Xiaohongshu serves a different page per device, and some links only open on one of them.
// Without a User-Agent of our own, the page depends on the device Obsidian runs on.
const PAGE_ATTEMPTS = [
	{ name: "desktop", userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36" },
	{ name: "mobile", userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1" },
];

export default class XHSImporterPlugin extends Plugin {
	settings: XHSImporterSettings;

	// Plugin lifecycle: Load settings and register UI/command elements
	async onload() {
		await this.loadSettings();

		// Add ribbon icon to trigger note import
		this.addRibbonIcon("book", "Import Xiaohongshu note", async () => {
			const input = await this.promptForShareText();
			if (input && input.text) {
				const url = this.extractURL(input.text);
				if (url) {
					await this.importXHSNote(url, input.category, input.downloadMedia);
				} else {
					new Notice("No valid Xiaohongshu URL found in the text.");
				}
			}
		});

		// Add command for importing notes via command palette
		this.addCommand({
			id: "import",
			name: "Import Xiaohongshu note",
			callback: async () => {
				const input = await this.promptForShareText();
				if (input && input.text) {
					const url = this.extractURL(input.text);
					if (url) {
						await this.importXHSNote(url, input.category, input.downloadMedia);
					} else {
						new Notice("No valid Xiaohongshu URL found in the text.");
					}
				}
			},
		});

		// Register settings tab
		this.addSettingTab(new XHSImporterSettingTab(this.app, this));
	}

	// Load plugin settings from storage
	async loadSettings() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
	}

	// Save plugin settings to storage
	async saveSettings() {
		await this.saveData(this.settings);
	}

	// Prompt user for share text and category via modal
	async promptForShareText(): Promise<{ text: string | null; category: string; downloadMedia: boolean } | null> {
		return new Promise((resolve) => {
			const modal = new XHSInputModal(this.app, this.settings, (result) => resolve(result));
			modal.open();
		});
	}

	// Extract Xiaohongshu URL from share text
	extractURL(shareText: string): string | null {
		// First try to match mobile share links (xhslink.com and the newer xhslink.cn, any path)
		const mobileUrlMatch = shareText.match(/https?:\/\/xhslink\.(?:com|cn)\/[A-Za-z0-9._~%\/?=&-]+/);
		if (mobileUrlMatch) {
			return mobileUrlMatch[0];
		}

		// Then try to match desktop/web links (both discovery/item and explore formats).
		// Outside mainland China the site now lives on rednote.com.
		const webUrlMatch = shareText.match(/https?:\/\/(?:www\.)?(?:xiaohongshu|rednote)\.com\/(?:discovery\/item|explore)\/[a-zA-Z0-9]+(?:\?[^\s,，]*)?/);
		if (webUrlMatch) {
			// Normalize explore URLs to discovery/item format
			return webUrlMatch[0].replace("/explore/", "/discovery/item/");
		}

		return null;
	}

	// Sanitize title for media filenames, removing emojis and special characters
	sanitizeFilename(title: string): string {
		// Keep only alphanumeric, Chinese characters, spaces, and safe symbols (-, _)
		let sanitized = title.replace(/[^a-zA-Z0-9\u4e00-\u9fa5\s-_]/g, "").trim();
		sanitized = sanitized.replace(/\s+/g, "-");
		sanitized = sanitized.length > 0 ? sanitized : "Untitled";
		return sanitized.substring(0, 50); // Limit to 50 chars
	}

	// Download media file and save to vault
	async downloadMediaFile(url: string, folderPath: string, filename: string): Promise<string> {
		try {
			const response = await fetch(url);
			if (!response.ok) throw new Error(`HTTP error ${response.status}`);
			const blob = await response.blob();
			const arrayBuffer = await blob.arrayBuffer();
			const filePath = `${folderPath}/${filename}`;
			await this.app.vault.adapter.writeBinary(filePath, arrayBuffer);
			return filename; // Return filename for Markdown reference
		} catch (error) {
			console.log(`Failed to download media from ${url}: ${error.message}`);
			new Notice(`Failed to download media: ${error.message}`);
			return url; // Fallback to original URL
		}
	}

	// Main function to import a Xiaohongshu note
	async importXHSNote(url: string, category: string, downloadMedia: boolean) {
		try {
			// Throws instead of returning an empty note, so a failed import never leaves a file behind
			const { title, videoUrl, images, content, isVideo } = await this.fetchNote(url);

			// Build frontmatter and initial Markdown
			const noteDate = new Date().toISOString().split("T")[0];
			const importedAt = new Date().toLocaleString();
			let markdown = `---
title: ${title}
source: ${url}
date: ${noteDate}
Imported At: ${importedAt}
category: ${category}
---
# ${title}\n\n`;

			// Define folder structure
			const baseFolder = this.settings.defaultFolder || "";
			const mediaFolder = `${baseFolder}/media`;
			const categoryFolder = category || "Uncategorized";
			const folderPath = baseFolder ? `${baseFolder}/${categoryFolder}` : categoryFolder;

			// Sanitize title for note filename (less strict)
			let safeTitle = title.replace(/[/\\?%*:|"<>]/g, "-").trim();
			safeTitle = safeTitle.length > 0 ? safeTitle : "Untitled";
			safeTitle = safeTitle.substring(0, 50);
			const filename = isVideo ? `[V]${safeTitle}` : safeTitle;
			const filePath = await this.uniqueNotePath(folderPath, filename);

			// Stricter sanitization for media filenames
			const mediaSafeTitle = this.sanitizeFilename(title);

			// Create folders if they don’t exist
			if (!await this.app.vault.adapter.exists(folderPath)) {
				await this.app.vault.createFolder(folderPath);
			}
			if (downloadMedia && !await this.app.vault.adapter.exists(mediaFolder)) {
				await this.app.vault.createFolder(mediaFolder);
			}

			// Handle video notes
			if (isVideo) {
				if (videoUrl) {
					let finalVideoUrl = videoUrl;
					if (downloadMedia) {
						const videoFilename = `${mediaSafeTitle}-${Date.now()}.mp4`;
						const downloadedFilename = await this.downloadMediaFile(videoUrl, mediaFolder, videoFilename);
						finalVideoUrl = downloadedFilename.startsWith("http") ? downloadedFilename : `../media/${downloadedFilename}`;
					}
					markdown += `<video controls src="${finalVideoUrl}" width="100%"></video>\n\n`;
				} else if (images.length > 0) {
					let finalImageUrl = images[0];
					if (downloadMedia) {
						const imageFilename = `${mediaSafeTitle}-0-${Date.now()}.jpg`; // Use index 0 to match later logic
						const downloadedFilename = await this.downloadMediaFile(images[0], mediaFolder, imageFilename);
						finalImageUrl = downloadedFilename.startsWith("http") ? downloadedFilename : `../media/${downloadedFilename}`;
					}
					markdown += `[![Cover Image](${finalImageUrl})](${url})\n\n`;
					new Notice("Video URL not found; using cover image as fallback.");
				}
				const cleanContent = content.replace(/#\S+/g, "").trim();
				markdown += `${cleanContent.split("\n").join("\n")}\n\n`;

				const tags = this.extractTags(content);
				if (tags.length > 0) {
					markdown += "```\n";
					markdown += tags.map((tag) => `#${tag}`).join(" ") + "\n";
					markdown += "```\n";
				}
			}
			// Handle non-video notes
			else {
				let downloadedImages: string[] = [];
				if (images.length > 0) {
					if (downloadMedia) {
						// Download all images, including the first one (which will be used as the cover)
						for (let i = 0; i < images.length; i++) {
							const imageFilename = `${mediaSafeTitle}-${i}-${Date.now()}.jpg`;
							const downloadedFilename = await this.downloadMediaFile(images[i], mediaFolder, imageFilename);
							const finalImageUrl = downloadedFilename.startsWith("http") ? downloadedFilename : `../media/${downloadedFilename}`;
							downloadedImages.push(finalImageUrl);
						}
					} else {
						downloadedImages = images;
					}

					// Use the first downloaded image as the cover image (no separate download for cover)
					markdown += `![Cover Image](${downloadedImages[0]})\n\n`;
				}

				const cleanContent = content.replace(/#[^#\s]*(?:\s+#[^#\s]*)*\s*/g, "").trim();
				markdown += `${cleanContent.split("\n").join("\n")}\n\n`;

				const tags = this.extractTags(content);
				if (tags.length > 0) {
					markdown += "```\n";
					markdown += tags.map((tag) => `#${tag}`).join(" ") + "\n";
					markdown += "```\n\n";
				}

				if (images.length > 0) {
					// Add all images (including the first one, which is already used as the cover)
					const imageMarkdown = downloadedImages.map((url) => `![Image](${url})`).join("\n");
					markdown += `${imageMarkdown}\n`;
				}
			}

			// Create and open the note
			const file = await this.app.vault.create(filePath, markdown);
			await this.app.workspace.getLeaf(true).openFile(file);

			// Update last used category
			this.settings.lastCategory = category;
			await this.saveSettings();

			new Notice(`Imported Xiaohongshu note as ${filePath}`);
		} catch (error) {
			console.log(`Failed to import note from ${url}: ${error.message}`);
			// Longer than the default so the code can be read or captured for a bug report
			new Notice(`Failed to import note: ${error.message}`, 20000);
		}
	}

	// Two notes can share a title; number the later ones instead of failing
	async uniqueNotePath(folderPath: string, filename: string): Promise<string> {
		let path = `${folderPath}/${filename}.md`;
		for (let n = 2; await this.app.vault.adapter.exists(path); n++) {
			path = `${folderPath}/${filename} (${n}).md`;
		}
		return path;
	}

	// Load the page as a desktop browser, then as a phone, until one of them holds the note
	async fetchNote(url: string): Promise<XHSNote> {
		const noteId = url.match(/\/(?:item|explore)\/([a-zA-Z0-9]+)/)?.[1] ?? null;
		const failures: { code: FailureCode; detail: string }[] = [];

		for (const attempt of PAGE_ATTEMPTS) {
			try {
				const response = await requestUrl({
					url,
					headers: {
						"User-Agent": attempt.userAgent,
						"Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
						"Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
					},
					throw: false,
				});
				try {
					return this.parseNote(response.text, noteId);
				} catch (error) {
					if (!(error instanceof XHSImportError)) throw error;
					const code = this.codeForStatus(response.status) ?? error.code;
					failures.push({ code, detail: `${attempt.name}: HTTP ${response.status}, ${code}, ${error.detail}` });
				}
			} catch (error) {
				failures.push({ code: "XHS-NETWORK", detail: `${attempt.name}: ${error.message}` });
			}
		}

		const code = FAILURE_PRIORITY.find((c) => failures.some((f) => f.code === c)) ?? "XHS-NO-DATA";
		throw new XHSImportError(code, failures.map((f) => f.detail).join(" | "));
	}

	// The HTTP status, when it already says why there is no note (461 and 471 are Xiaohongshu's verification pages)
	codeForStatus(status: number): FailureCode | null {
		if (status === 404 || status === 410) return "XHS-UNAVAILABLE";
		if ([401, 403, 429, 461, 471].includes(status)) return "XHS-LOGIN";
		return null;
	}

	// Read the note out of a page, or throw an XHSImportError that says why there is none
	parseNote(html: string, noteId: string | null): XHSNote {
		const pageTitle = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/)?.[1] ?? "").trim();
		const stateMatch = html.match(/window\.__INITIAL_STATE__\s*=\s*([\s\S]*?)<\/script>/);

		let state: any = null;
		let parseError = "";
		if (stateMatch) {
			const json = this.stateToJson(stateMatch[1].trim().replace(/;$/, ""));
			try {
				state = JSON.parse(json);
			} catch (e) {
				// Quote the spot that broke, which is what is needed to fix the next format change
				const position = Number(e.message.match(/position (\d+)/)?.[1] ?? NaN);
				parseError = isNaN(position) ? e.message : `near "${json.slice(Math.max(0, position - 30), position + 20)}"`;
			}
		}

		const note = this.findNote(state, noteId);
		if (note) {
			const isVideo = note.type === "video";
			return {
				title: note.title || pageTitle.replace(/ - (?:小红书|rednote)$/, "") || "Untitled Xiaohongshu Note",
				content: this.cleanDescription(note.desc || ""),
				images: this.getImageUrls(note),
				videoUrl: this.getVideoUrl(note),
				isVideo,
			};
		}

		const detail = `title "${pageTitle.slice(0, 40)}"`;
		if (parseError) throw new XHSImportError("XHS-FORMAT", `${detail}, ${parseError}`);
		if (/登录|验证|captcha|log ?in|verif/i.test(pageTitle)) throw new XHSImportError("XHS-LOGIN", detail);
		if (!state) throw new XHSImportError("XHS-NO-DATA", detail);
		// A normal page that carries no note is Xiaohongshu's "page is gone" page or its home page
		if (state.note?.noteDetailMap || state.noteData) throw new XHSImportError("XHS-UNAVAILABLE", detail);
		throw new XHSImportError("XHS-FORMAT", `${detail}, keys ${Object.keys(state).slice(0, 8).join(",")}`);
	}

	// The state is a JavaScript object, not JSON: it can hold undefined, new Map([]), new Set([]) and so on.
	// Turn those into null, but only outside strings so the note's own text is never touched.
	stateToJson(source: string): string {
		const token = /"[^"\\]*(?:\\[\s\S][^"\\]*)*"|\bnew\s+[\w$.]+\s*\(|\b(?:undefined|NaN|Infinity)\b/g;
		let result = "";
		let last = 0;
		let match: RegExpExecArray | null;
		while ((match = token.exec(source))) {
			result += source.slice(last, match.index);
			if (match[0][0] === '"') {
				// JSON does not allow raw control characters inside strings
				result += match[0].replace(/[\u0000-\u001f]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
			} else {
				if (match[0].endsWith("(")) token.lastIndex = this.endOfCall(source, token.lastIndex);
				result += "null";
			}
			last = token.lastIndex;
		}
		return result + source.slice(last);
	}

	// Index just after the ")" that closes a call whose arguments start at the given index
	endOfCall(source: string, start: number): number {
		const token = /"[^"\\]*(?:\\[\s\S][^"\\]*)*"|[()]/g;
		token.lastIndex = start;
		let depth = 1;
		let match: RegExpExecArray | null;
		while (depth > 0 && (match = token.exec(source))) {
			if (match[0] === "(") depth++;
			if (match[0] === ")") depth--;
		}
		return depth === 0 ? token.lastIndex : source.length;
	}

	// Find the note in the desktop layout, then in the mobile one
	findNote(state: any, noteId: string | null): any | null {
		const hasNote = (note: any) => !!note && !!(note.title || note.desc || note.imageList?.length || note.video);

		const map = state?.note?.noteDetailMap;
		if (map) {
			// Without an id (short links) the page's own first note is the shared one
			const ids = noteId ? [noteId] : [state.note.firstNoteId, ...Object.keys(map)];
			for (const id of ids) {
				if (hasNote(map[id]?.note)) return map[id].note;
			}
		}

		const mobileNote = state?.noteData?.data?.noteData;
		const isOtherNote = !!noteId && !!mobileNote?.noteId && mobileNote.noteId !== noteId;
		return hasNote(mobileNote) && !isOtherNote ? mobileNote : null;
	}

	// Image URLs; desktop pages use urlDefault, mobile pages use url
	getImageUrls(note: any): string[] {
		return (note.imageList || [])
			.map((img: any) => img.urlDefault || img.url || "")
			.map((url: string) => (url.startsWith("//") ? `https:${url}` : url))
			.filter((url: string) => url.startsWith("http"));
	}

	// Video URL, preferring h264
	getVideoUrl(note: any): string | null {
		const stream = note.video?.media?.stream;
		return stream?.h264?.[0]?.masterUrl || stream?.h265?.[0]?.masterUrl || null;
	}

	// Remove topic and sticker markers from the note text
	cleanDescription(desc: string): string {
		return desc
			.replace(/\[话题\]/g, "")
			.replace(/\[[^\]]+\]/g, "")
			.trim();
	}

	// Extract tags from content
	extractTags(content: string): string[] {
		const tagMatches = content.match(/#\S+/g) || [];
		return tagMatches.map((tag) => tag.replace("#", "").trim());
	}

	// Plugin lifecycle: Cleanup on unload (currently empty)
	onunload() {}
}

class XHSImporterSettingTab extends PluginSettingTab {
	plugin: XHSImporterPlugin;

	constructor(app: App, plugin: XHSImporterPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();

		// Default folder setting
		new Setting(containerEl)
			.setName("Default folder")
			.setDesc("Base folder where category subfolders will be created (e.g., 'XHS Notes'). Leave empty for vault root.")
			.addText((text) =>
				text
					.setPlaceholder("XHS Notes")
					.setValue(this.plugin.settings.defaultFolder)
					.onChange(async (value) => {
						this.plugin.settings.defaultFolder = value.trim();
						await this.plugin.saveSettings();
					})
			);

		// Download media toggle
		new Setting(containerEl)
			.setName("Download media")
			.setDesc("Default setting: if enabled, images and videos will be downloaded locally to 'XHS Notes/media/'. Can be overridden per import.")
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.downloadMedia)
					.onChange(async (value) => {
						this.plugin.settings.downloadMedia = value;
						await this.plugin.saveSettings();
					})
			);

		// Category management
		new Setting(containerEl)
			.setName("Categories")
			.setHeading();

		containerEl.createEl("p", { text: "Add, edit, or remove categories for organizing notes. Use Up/Down to reorder." });

		this.plugin.settings.categories.forEach((category, index) => {
			const setting = new Setting(containerEl)
				.setName(`Category ${index + 1}`)
				.addText((text) =>
					text
						.setValue(category)
						.onChange(async (value) => {
							this.plugin.settings.categories[index] = value.trim();
							await this.plugin.saveSettings();
						})
				);

			setting.addButton((button) =>
				button
					.setIcon("arrow-up")
					.setTooltip("Move up")
					.setDisabled(index === 0)
					.onClick(async () => {
						if (index > 0) {
							[this.plugin.settings.categories[index], this.plugin.settings.categories[index - 1]] =
								[this.plugin.settings.categories[index - 1], this.plugin.settings.categories[index]];
							await this.plugin.saveSettings();
							this.display();
						}
					})
			);

			setting.addButton((button) =>
				button
					.setIcon("arrow-down")
					.setTooltip("Move down")
					.setDisabled(index === this.plugin.settings.categories.length - 1)
					.onClick(async () => {
						if (index < this.plugin.settings.categories.length - 1) {
							[this.plugin.settings.categories[index], this.plugin.settings.categories[index + 1]] =
								[this.plugin.settings.categories[index + 1], this.plugin.settings.categories[index]];
							await this.plugin.saveSettings();
							this.display();
						}
					})
			);

			setting.addButton((button) =>
				button
					.setButtonText("Remove")
					.onClick(async () => {
						this.plugin.settings.categories.splice(index, 1);
						await this.plugin.saveSettings();
						this.display();
					})
			);
		});

		new Setting(containerEl)
			.addButton((button) =>
				button
					.setButtonText("Add category")
					.onClick(async () => {
						this.plugin.settings.categories.push("New Category");
						await this.plugin.saveSettings();
						this.display();
					})
			);
	}
}

// Modal for user input during import
class XHSInputModal extends Modal {
	result: { text: string | null; category: string; downloadMedia: boolean } | null = null;
	onSubmit: (result: { text: string | null; category: string; downloadMedia: boolean } | null) => void;
	settings: XHSImporterSettings;
	selectedCategory: string;
	downloadMedia: boolean;

	constructor(app: App, settings: XHSImporterSettings, onSubmit: (result: { text: string | null; category: string; downloadMedia: boolean } | null) => void) {
		super(app);
		this.settings = settings;
		this.onSubmit = onSubmit;
		this.selectedCategory = this.settings.lastCategory && this.settings.categories.includes(this.settings.lastCategory)
			? this.settings.lastCategory
			: this.settings.categories[0] || "其他";
		this.downloadMedia = this.settings.downloadMedia;
	}

	onOpen() {
		const { contentEl } = this;
		// Apply CSS class to modal content
		contentEl.addClass("xhs-modal-content");

		contentEl.createEl("h2", { text: "Import Xiaohongshu note" });

		// Share text input
		const textRow = contentEl.createEl("div", { cls: "xhs-modal-row" });
		textRow.createEl("p", { text: "Paste the share text below:" });
		const input = textRow.createEl("textarea", {
			cls: "xhs-modal-textarea",
			attr: { placeholder: "e.g., 64 不叫小黄了发布了一篇小红书笔记..." },
		});

		// Category selection
		const categoryRow = contentEl.createEl("div", { cls: "xhs-modal-row" });
		categoryRow.createEl("p", { text: "Select a category:" });
		const chipContainer = categoryRow.createEl("div", { cls: "xhs-chip-container" });

		// Helper function to update chip styles
		const updateChipStyles = () => {
			chipContainer.querySelectorAll("button").forEach((btn) => {
				if (btn.textContent === this.selectedCategory) {
					btn.classList.add("xhs-chip--selected");
				} else {
					btn.classList.remove("xhs-chip--selected");
				}
			});
		};

		// Add user-defined categories
		this.settings.categories.forEach((category) => {
			const chip = chipContainer.createEl("button", {
				text: category,
				cls: "xhs-chip",
			});
			if (category === this.selectedCategory) {
				chip.classList.add("xhs-chip--selected");
			}

			chip.addEventListener("click", () => {
				this.selectedCategory = category;
				updateChipStyles();
			});
		});

		// Add hardcoded "其他" category
		const otherChip = chipContainer.createEl("button", {
			text: "其他",
			cls: "xhs-chip",
		});
		if ("其他" === this.selectedCategory) {
			otherChip.classList.add("xhs-chip--selected");
		}

		otherChip.addEventListener("click", () => {
			this.selectedCategory = "其他";
			updateChipStyles();
		});

		// Download media option
		const downloadRow = contentEl.createEl("div", { cls: ["xhs-modal-row", "xhs-download-row"] });
		const downloadWrapper = downloadRow.createEl("div", { cls: "xhs-download-wrapper" });
		const checkboxId = "download-media-checkbox";
		const checkbox = downloadWrapper.createEl("input", { attr: { type: "checkbox", id: checkboxId } });
		checkbox.checked = this.downloadMedia;
		checkbox.addEventListener("change", () => {
			this.downloadMedia = checkbox.checked;
		});
		const label = downloadWrapper.createEl("label", {
			text: "Download media locally for this import",
			cls: "xhs-download-label",
			attr: { for: checkboxId },
		});

		// Submit button
		const buttonRow = contentEl.createEl("div", { cls: ["xhs-modal-row", "xhs-button-row"] });
		const submitButton = buttonRow.createEl("button", {
			text: "Import",
			cls: "xhs-submit-button",
		});

		submitButton.addEventListener("click", () => {
			this.result = { text: input.value.trim(), category: this.selectedCategory, downloadMedia: this.downloadMedia };
			this.close();
		});

		input.addEventListener("keypress", (e) => {
			if (e.key === "Enter" && !e.shiftKey) {
				e.preventDefault();
				this.result = { text: input.value.trim(), category: this.selectedCategory, downloadMedia: this.downloadMedia };
				this.close();
			}
		});
	}

	onClose() {
		this.onSubmit(this.result);
	}
}
