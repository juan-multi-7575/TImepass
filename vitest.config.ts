import { defineConfig, configDefaults } from 'vitest/config';

export default defineConfig({
  test: {
    // dist/** listed explicitly: compiled test copies must never run, even if
    // vitest's default exclude set drifts between major versions.
    exclude: [...configDefaults.exclude, 'dist/**', 'analysis-repos/**'],
  },
});
