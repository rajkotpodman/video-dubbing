/**
 * Build information injection script
 * Reads the build platform and architecture information from environment variables and writes it to package.json.
 *
 * Note: The CUDA acceleration package is now downloaded dynamically at runtime and is no longer bound to a specific version at build time.
 */

const fs = require('fs');
const path = require('path');

// getpackage.jsonpath
const packageJsonPath = path.join(process.cwd(), 'package.json');

try {
  // readpackage.json
  const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));

  // Get build information from environment variables
  const platform = process.env.BUILD_PLATFORM;
  const arch = process.env.BUILD_ARCH;

  // createbuildInfoobject
  const buildInfo = {
    platform,
    arch,
    buildDate: new Date().toISOString(),
  };

  // willbuildInfowritepackage.json
  packageJson.buildInfo = buildInfo;

  // Write the updatedpackage.json
  fs.writeFileSync(packageJsonPath, JSON.stringify(packageJson, null, 2));

  console.log('Build info injected successfully:', buildInfo);
} catch (error) {
  console.error('Error injecting build info:', error);
  process.exit(1);
}
