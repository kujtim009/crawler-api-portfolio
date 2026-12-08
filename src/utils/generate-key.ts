import { randomBytes } from 'crypto';

/**
 * Generate a secure random API key.
 * Format: fgx_<32 random hex chars>
 */
export function generateApiKey(): string {
  return 'fgx_' + randomBytes(16).toString('hex');
}

// When run directly from CLI: generate and print a key
if (require.main === module) {
  const key = generateApiKey();
  console.log('\nGenerated API key:\n');
  console.log(`  ${key}\n`);
  console.log('Add it to your .env file:');
  console.log(`  API_KEYS=${key}\n`);
  console.log('Or append to existing keys:');
  console.log(`  API_KEYS=existing-key,${key}\n`);
}
