import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTypeScript from "eslint-config-next/typescript";

export default defineConfig([
	...nextVitals,
	...nextTypeScript,
	globalIgnores([
		".next/**",
		".open-next/**",
		".wrangler/**",
		".agents/**",
		".specify/**",
		"cloudflare-env.d.ts",
		"out/**",
		"build/**",
		"coverage/**",
		"playwright-report/**",
		"test-results/**",
		"next-env.d.ts",
	]),
]);
