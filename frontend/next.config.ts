export default {
  async rewrites() {
    return [
      {
        source: '/tosbi/:path*',
        destination: 'https://tosbi-demo.tosbi-protection.workers.dev/:path*',
      },
    ];
  },
};