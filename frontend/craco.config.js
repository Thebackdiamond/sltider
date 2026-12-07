// craco.config.js
const path = require("path");
require("dotenv").config();

// Check if we're in development/preview mode (not production build)
// Craco sets NODE_ENV=development for start, NODE_ENV=production for build
const isDevServer = process.env.NODE_ENV !== "production";

let webpackConfig = {
  eslint: {
    enable: false,
  },
  webpack: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
    },
    configure: (webpackConfig) => {
      // Performance optimizations
      if (!isDevServer) {
        // Production optimizations
        webpackConfig.optimization = {
          ...webpackConfig.optimization,
          splitChunks: {
            chunks: 'all',
            cacheGroups: {
              vendor: {
                test: /[\\/]node_modules[\\/]/,
                name: 'vendors',
                chunks: 'initial', // lazy chunks (the maps) keep their own dependencies
                priority: 10,
              },
              common: {
                name: 'common',
                minChunks: 2,
                chunks: 'all',
                priority: 5,
              },
            },
          },
          runtimeChunk: 'single',
        };

        // Add compression plugin for production
        const CompressionPlugin = require('compression-webpack-plugin');
        webpackConfig.plugins.push(new CompressionPlugin());
        
        // Optimize CSS loading to prevent render blocking
        const MiniCssExtractPlugin = webpackConfig.plugins.find(
          plugin => plugin.constructor.name === 'MiniCssExtractPlugin'
        );
        
        if (MiniCssExtractPlugin) {
          MiniCssExtractPlugin.options = {
            ...MiniCssExtractPlugin.options,
            runtime: false,
            insert: (linkTag) => {
              // Load CSS asynchronously with high priority
              linkTag.rel = 'preload';
              linkTag.as = 'style';
              linkTag.onload = function() {
                this.onload = null;
                this.rel = 'stylesheet';
              };
              // Add media print trick for faster rendering
              linkTag.media = 'print';
              linkTag.onload = function() {
                this.onload = null;
                this.media = 'all';
              };
            },
          };
        }
      }

      // Add ignored patterns to reduce watched directories
        webpackConfig.watchOptions = {
          ...webpackConfig.watchOptions,
          ignored: [
            '**/node_modules/**',
            '**/.git/**',
            '**/build/**',
            '**/dist/**',
            '**/coverage/**',
            '**/public/**',
        ],
      };
      return webpackConfig;
    },
  },
};

module.exports = webpackConfig;
