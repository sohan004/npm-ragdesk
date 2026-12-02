import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm', 'cjs'],
  dts: true,
  sourcemap: true,
  clean: true,
  target: 'node20',
  platform: 'node',
  shims: true,
  splitting: false,
  treeshake: true,
  // Provider SDKs are optional peer dependencies loaded on demand.
  external: [
    'openai',
    '@anthropic-ai/sdk',
    '@google/genai',
    '@aws-sdk/client-bedrock-runtime',
    '@qdrant/js-client-rest',
    '@pinecone-database/pinecone',
    '@zilliz/milvus2-sdk-node',
  ],
});
