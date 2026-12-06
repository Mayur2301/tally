import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['**/dist/**', '**/.wrangler/**', 'apps/desktop/out/**', 'apps/desktop/release/**', '.next/**'] },
  ...tseslint.configs.recommended,
);
