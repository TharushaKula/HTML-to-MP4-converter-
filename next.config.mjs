/** @type {import('next').NextConfig} */
const nextConfig = {
  // puppeteer-core must stay a real Node require, never bundled by Next.
  serverExternalPackages: ["puppeteer-core"],
  // The uploaded bundle HTML is ~2MB; allow generous Server Action / route body.
  experimental: {
    serverActions: { bodySizeLimit: "16mb" },
  },
};

export default nextConfig;
