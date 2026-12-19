import { defineConfig } from 'eslint/config';
import tseslint from 'typescript-eslint';
import prettierRecommended from 'eslint-plugin-prettier/recommended';
import globals from 'globals';

export default defineConfig(
    { ignores: ['dist/', 'node_modules/'] },
    tseslint.configs.recommended,
    prettierRecommended,
    {
        languageOptions: {
            globals: globals.node,
        },
        rules: {
            'prettier/prettier': 'warn',
            // typescript-eslint's recommended set reported this as a warning when this config was first written
            '@typescript-eslint/no-explicit-any': 'warn',
        },
    }
);
