import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, watch } from "node:fs";
import { join } from "node:path";
import { build, context } from "esbuild";
import { createBuildOptions, packageRoot } from "./build-options.mjs";

const isWatch = process.argv.includes("--watch");
const staticDir = join(packageRoot, "static");

// Chrome only
const targetBrowser = "chrome";
const outDir = join(packageRoot, "dist-chrome");

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

const buildOptions = createBuildOptions(isWatch);

// Copy all non-manifest files from static/ directory recursively (platform-independent)
const copyStaticDir = (sourceDir, destDir, isRoot) => {
	mkdirSync(destDir, { recursive: true });
	for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
		if (isRoot && entry.name.startsWith("manifest.")) continue;
		const source = join(sourceDir, entry.name);
		const destination = join(destDir, entry.name);
		if (entry.isDirectory()) {
			copyStaticDir(source, destination, false);
		} else if (entry.isFile()) {
			copyFileSync(source, destination);
		}
	}
};

const copyStatic = () => {
	// Use browser-specific manifest
	const manifestSource = join(staticDir, `manifest.${targetBrowser}.json`);
	const manifestDest = join(outDir, "manifest.json");
	copyFileSync(manifestSource, manifestDest);

	copyStaticDir(staticDir, outDir, true);

	// Copy PDF.js worker from node_modules (check both local and monorepo root)
	let pdfWorkerSource = join(packageRoot, "node_modules/pdfjs-dist/build/pdf.worker.min.mjs");
	if (!existsSync(pdfWorkerSource)) {
		pdfWorkerSource = join(packageRoot, "../../node_modules/pdfjs-dist/build/pdf.worker.min.mjs");
	}
	const pdfWorkerDestDir = join(outDir, "pdfjs-dist/build");
	mkdirSync(pdfWorkerDestDir, { recursive: true });
	const pdfWorkerDest = join(pdfWorkerDestDir, "pdf.worker.min.mjs");
	copyFileSync(pdfWorkerSource, pdfWorkerDest);

	console.log(`Built for ${targetBrowser} in ${outDir}`);
};

const run = async () => {
	if (isWatch) {
		const ctx = await context(buildOptions);
		await ctx.watch();
		copyStatic();

		// Watch the entire static directory once; handle both "change" and atomic-save "rename" events.
		let copyTimer;
		watch(staticDir, { recursive: true }, (eventType) => {
			if (eventType !== "change" && eventType !== "rename") return;
			clearTimeout(copyTimer);
			copyTimer = setTimeout(() => {
				try {
					console.log("\nStatic files changed, copying...");
					copyStatic();
				} catch (error) {
					console.error("Failed to copy static files:", error);
				}
			}, 50);
		});

		process.stdout.write("Watching for changes...\n");
	} else {
		await build(buildOptions);
		copyStatic();
	}
};

run().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
