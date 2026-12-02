import { FlatCompat } from "@eslint/eslintrc";
import react from "eslint-plugin-react";

const compat = new FlatCompat({ baseDirectory: import.meta.dirname });

const config = [
  { ignores: [".next/**", "node_modules/**", "next-env.d.ts", "test-results/**", "playwright-report/**"] },
  ...compat.extends("next/core-web-vitals", "next/typescript"),
  {
    plugins: { react },
    rules: {
      "react/no-danger": "error",
      "react/forbid-dom-props": ["error", { forbid: ["style"] }],
      "no-console": "error",
      "@next/next/no-html-link-for-pages": "off",
      "no-eval": "error",
      "no-implied-eval": "error",
      "no-new-func": "error",
    },
  },
  { files: ["lib/log.ts"], rules: { "no-console": "off" } },
];

export default config;
