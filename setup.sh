#!/bin/bash
# ==========================================================
# setup.sh — Auto-install semua dependency buat WhatsApp-bot
# Support: Termux (Android) & Colab/Ubuntu/Debian
# ==========================================================

set -e

echo "========================================"
echo "  WhatsApp-bot Setup"
echo "========================================"

# Deteksi environment
if [ -n "$TERMUX_VERSION" ] || [ -d "/data/data/com.termux" ]; then
    ENV="termux"
elif [ -f "/etc/debian_version" ]; then
    ENV="debian"
else
    ENV="unknown"
fi

echo "🔍 Environment terdeteksi: $ENV"
echo ""

# ---------- Install system dependencies ----------
if [ "$ENV" = "termux" ]; then
    echo "📦 Update & install package Termux..."
    pkg update -y
    pkg install -y python imagemagick ffmpeg
    pip install --upgrade yt-dlp

elif [ "$ENV" = "debian" ]; then
    echo "📦 Update & install package apt (Colab/Ubuntu)..."
    apt-get update -qq
    apt-get install -y python3 python3-pip imagemagick ffmpeg
    pip3 install --upgrade yt-dlp

else
    echo "⚠️  Environment gak terdeteksi (bukan Termux/Debian)."
    echo "   Install manual: imagemagick, ffmpeg, python, yt-dlp"
fi

echo ""

# ---------- Cek hasil instalasi ----------
echo "🔎 Cek versi tools yang wajib ada:"
for cmd in "magick -version" "convert -version" "ffmpeg -version" "yt-dlp --version"; do
    bin=$(echo "$cmd" | cut -d' ' -f1)
    if command -v "$bin" >/dev/null 2>&1; then
        echo "  ✅ $bin ditemukan"
    else
        echo "  ❌ $bin TIDAK ditemukan"
    fi
done

echo ""
echo "========================================"
echo "  ✅ Setup selesai!"
echo "  Jalanin bot dengan: node botwa.js"
echo "========================================"
