const {
    default: makeWASocket,
    useMultiFileAuthState,
    delay,
    fetchLatestBaileysVersion,
    DisconnectReason,
    downloadContentFromMessage,
    generateWAMessage,
    generateWAMessageFromContent,
    jidNormalizedUser
} = require("@whiskeysockets/baileys");
require("dotenv").config();
const pino = require("pino");
const readline = require("readline");
const { exec, execFile } = require("child_process");
const fs = require("fs");
const crypto = require("crypto");
const axios = require("axios");
const { createCanvas, loadImage } = require("@napi-rs/canvas");

// Cache in-memory buat gambar emoji Twemoji biar gak download ulang tiap request
const emojiImageCache = new Map();
const emojiTestRegex = /\p{Extended_Pictographic}/u;

// Ambil image emoji berwarna dari CDN Twemoji (dicoba dgn variation selector dulu, fallback tanpa)
async function getEmojiImage(emojiChar) {
    if (emojiImageCache.has(emojiChar)) return emojiImageCache.get(emojiChar);

    const codepointsWithVS = [...emojiChar].map(c => c.codePointAt(0).toString(16)).join('-');
    const codepointsNoVS = [...emojiChar]
        .map(c => c.codePointAt(0).toString(16))
        .filter(cp => cp !== 'fe0f')
        .join('-');

    const urls = [
        `https://cdn.jsdelivr.net/gh/twitter/twemoji@14.0.2/assets/72x72/${codepointsWithVS}.png`,
        `https://cdn.jsdelivr.net/gh/twitter/twemoji@14.0.2/assets/72x72/${codepointsNoVS}.png`
    ];

    for (const url of urls) {
        try {
            const res = await axios.get(url, { responseType: "arraybuffer" });
            const img = await loadImage(Buffer.from(res.data));
            emojiImageCache.set(emojiChar, img);
            return img;
        } catch (e) { /* coba url berikutnya */ }
    }

    emojiImageCache.set(emojiChar, null);
    return null;
}

let publicMode = false;
let sock = null;
let keepAlive = true;

// Safety net global: 1 error di command manapun gak boleh bikin seluruh proses bot mati
process.on('unhandledRejection', (reason) => {
    console.error('⚠️ Unhandled Rejection (bot tetap jalan):', reason);
});
process.on('uncaughtException', (err) => {
    console.error('⚠️ Uncaught Exception (bot tetap jalan):', err);
});

// Wrapper ImageMagick: coba 'magick' (v7) dulu, kalau gak ada di sistem (mis. Colab yg masih v6) fallback ke 'convert'
let imBinaryCache = null; // cache biar gak ngecek ulang tiap panggilan
function runImageMagick(args, callback) {
    const tryBinary = (bin, onFail) => {
        exec(`${bin} ${args}`, (err, stdout, stderr) => {
            const notFound = err && /not found|ENOENT/i.test(String(stderr || err.message));
            if (notFound && onFail) return onFail();
            if (!err) imBinaryCache = bin;
            callback(err, stdout, stderr);
        });
    };

    if (imBinaryCache) return tryBinary(imBinaryCache, null);
    tryBinary('magick', () => tryBinary('convert', null));
}

// Jalanin binary eksternal pake args array (BUKAN string digabung) biar imun dari command injection,
// penting karena !play nerima query bebas dari user.
function execFileP(cmd, args) {
    return new Promise((resolve, reject) => {
        execFile(cmd, args, { maxBuffer: 1024 * 1024 * 20 }, (err, stdout, stderr) => {
            if (err) return reject(new Error((stderr || err.message || "").toString().trim().slice(0, 300)));
            resolve(stdout);
        });
    });
}

function getSock() { return sock; }

async function startBot(targetNumber = null, onPairingCode = null) {
    keepAlive = true;

    if (sock && sock.user) {
        console.log("Bot sudah berjalan aktif, melewatkan inisialisasi ulang.");
        return;
    }

    const { state, saveCreds } = await useMultiFileAuthState(process.env.SESSION_NAME || 'sesi_adit');
    const { version } = await fetchLatestBaileysVersion();

    sock = makeWASocket({
        version,
        auth: state,
        printQRInTerminal: targetNumber ? false : true,
        logger: pino({ level: "silent" }),
        browser: ["Ubuntu", "Chrome", "20.0.04"]
    });

    if (!sock.authState.creds.registered && targetNumber) {
        await delay(3000);
        try {
            const cleanNumber = targetNumber.replace(/[^0-9]/g, '');
            const kode = await sock.requestPairingCode(cleanNumber);
            if (onPairingCode) onPairingCode(kode);
        } catch (err) {
            console.error("Gagal meminta kode pairing:", err);
            if (onPairingCode) onPairingCode("ERROR");
        }
    }

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", async (up) => {
        const { connection, lastDisconnect } = up;
        if (connection === "close") {
            const reason = lastDisconnect?.error?.output?.statusCode;
            console.log(`Koneksi terputus. Alasan status code: ${reason}`);

            if (keepAlive && reason !== DisconnectReason.loggedOut) {
                console.log("Mencoba menyambung kembali secara otomatis dalam 5 detik...");
                await delay(5000);
                startBot(targetNumber, onPairingCode);
            } else {
                sock = null;
            }
        } else if (connection === "open") {
            console.clear();
            console.log("========================================");
            console.log("✅ DITZ DEV BOT: ACTIVE");
            console.log("========================================");
        }
    });

    sock.ev.on("messages.upsert", async (m) => {
        const msg = m.messages[0];
        if (!msg.message || msg.key.remoteJid === 'status@broadcast') return;

        const remoteJid = msg.key.remoteJid;
        const fromMe = msg.key.fromMe;
        const isGroup = remoteJid.endsWith('@g.us');
        const body = msg.message.conversation || msg.message.extendedTextMessage?.text || msg.message.imageMessage?.caption || msg.message.videoMessage?.caption || "";
        const budy = body.toLowerCase();
        const quotedMsg = msg.message.extendedTextMessage?.contextInfo?.quotedMessage;

        if (budy === "!public") {
            if (fromMe) { publicMode = true; await sock.sendMessage(remoteJid, { text: "✅ Mode: *PUBLIC*" }); }
            return;
        }
        if (budy === "!self") {
            if (fromMe) { publicMode = false; await sock.sendMessage(remoteJid, { text: "✅ Mode: *SELF*" }); }
            return;
        }

        if (!fromMe && !publicMode) return;

        // --- COMMANDS ---
        if (budy === "!menu") {
            const menu = `*DITZ DEV BOT*\n\n• !ping\n• !d\n• !left\n• !brat [teks]\n• !play [judul lagu]\n• !pin [keyword]\n• !s\n• !toimg\n• !tovn\n• !rvo\n• !tt\n• !hdtg\n• !ban\n• !kickall\n• !cht\n\n_Status: ${publicMode ? 'Public' : 'Self'}_`;
            try {
                await sock.sendMessage(remoteJid, { image: { url: 'https://files.catbox.moe/ilkh7i.jpg' }, caption: menu }, { quoted: msg });
            } catch (err) {
                await sock.sendMessage(remoteJid, { text: menu }, { quoted: msg });
            }
        }

        else if (budy === "!ping") {
            try { await sock.sendMessage(remoteJid, { text: "pong !! 🏓" }, { quoted: msg }); } catch (err) { console.error("Gagal !ping:", err); }
        }

        else if (budy === "!d") {
            const quotedContext = msg.message.extendedTextMessage?.contextInfo;
            if (!quotedContext || !quotedContext.stanzaId) {
                return await sock.sendMessage(remoteJid, { text: "💡 *Cara Pakai:*\nReply pesan yang mau dihapus lalu ketik *!d*" }, { quoted: msg });
            }

            const botJid = sock.user.id.split(':')[0] + '@s.whatsapp.net';
            const targetParticipant = quotedContext.participant || quotedContext.remoteJid;
            const isTargetFromMe = targetParticipant === botJid;

            const deleteKey = {
                remoteJid: remoteJid,
                fromMe: isTargetFromMe,
                id: quotedContext.stanzaId,
                participant: isGroup ? targetParticipant : undefined
            };

            try {
                await sock.sendMessage(remoteJid, { delete: deleteKey });
                await delay(1000);
                await sock.sendMessage(remoteJid, { delete: msg.key });
            } catch (err) {
                console.error("Gagal menghapus pesan:", err);
                await sock.sendMessage(remoteJid, { text: "❌ Gagal menghapus pesan. Jika di grup, pastikan bot sudah menjadi Admin!" }, { quoted: msg });
            }
        }

        else if (budy === "!left") {
            if (!isGroup) return await sock.sendMessage(remoteJid, { text: "❌ Fitur ini cuma bisa dipakai di dalam grup, Dit!" }, { quoted: msg });

            if (fromMe) {
                try {
                    await sock.sendMessage(remoteJid, { text: "Siap boss, saya izin keluar dari grup ini... 👋" });
                    await delay(1000);
                    await sock.groupLeave(remoteJid);
                } catch (err) {
                    console.error("Gagal keluar grup:", err);
                    await sock.sendMessage(remoteJid, { text: "❌ Gagal keluar dari grup." }, { quoted: msg });
                }
            } else {
                await sock.sendMessage(remoteJid, { text: "Yakin mau keluar? Sini dibantu admin bot... 🤭" }, { quoted: msg });
                await delay(1000);
                try {
                    await sock.groupParticipantsUpdate(remoteJid, [msg.key.participant], "remove");
                } catch (err) {
                    console.error("Gagal kick member lewat !left:", err);
                    await sock.sendMessage(remoteJid, { text: "❌ Gagal mengeksekusi! Pastikan bot sudah menjadi Admin di grup ini." }, { quoted: msg });
                }
            }
        }

        else if (budy.startsWith("!brat")) {
            const textToBrat = body.slice(5).trim();
            if (!textToBrat) return await sock.sendMessage(remoteJid, { text: "💡 *Cara Pakai:*\nKetik *!brat [teks dan emoji lu]*" }, { quoted: msg });

            let tempBratPng, tempBratWebp;
            try {
                const canvasSize = 512;
                const canvas = createCanvas(canvasSize, canvasSize);
                const ctx = canvas.getContext('2d');

                // 1. Setup Background Putih Bersih
                ctx.fillStyle = '#ffffff';
                ctx.fillRect(0, 0, canvasSize, canvasSize);

                // 2. Setup Gaya Dasar Teks
                ctx.fillStyle = '#000000';
                ctx.textBaseline = 'middle';

                let fontSize = 90;
                const words = textToBrat.split(' ');
                let lines = [];
                let currentLine = words[0];

                // Setup font sementara untuk hitung lebar bungkus baris
                ctx.font = `bold ${fontSize}px Arial`;

                for (let i = 1; i < words.length; i++) {
                    let width = ctx.measureText(currentLine + " " + words[i]).width;
                    if (width < (canvasSize - 60)) {
                        currentLine += " " + words[i];
                    } else {
                        lines.push(currentLine);
                        currentLine = words[i];
                    }
                }
                lines.push(currentLine);

                if (lines.length > 3) fontSize = 65;
                if (lines.length > 5) fontSize = 45;

                const lineHeight = fontSize * 1.1;
                const totalHeight = lines.length * lineHeight;
                let startY = (canvasSize - totalHeight) / 2 + (lineHeight / 2);
                const emojiBoxSize = fontSize * 0.92;

                // 3. Render Teks & Emoji per Grapheme Cluster (biar emoji gabungan/ZWJ ke-detect bener)
                const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });

                for (let j = 0; j < lines.length; j++) {
                    let currentX = 35;
                    const y = startY + (j * lineHeight);
                    const segments = [...segmenter.segment(lines[j])].map(s => s.segment);

                    ctx.font = `bold ${fontSize}px Arial, sans-serif`;
                    let textBuffer = "";

                    const flushText = () => {
                        if (!textBuffer) return;
                        ctx.fillText(textBuffer, currentX, y);
                        currentX += ctx.measureText(textBuffer).width;
                        textBuffer = "";
                    };

                    for (const seg of segments) {
                        if (emojiTestRegex.test(seg)) {
                            flushText();
                            // JALUR EMOJI: Gambar PNG Twemoji berwarna, bukan font
                            const img = await getEmojiImage(seg);
                            if (img) {
                                ctx.drawImage(img, currentX, y - emojiBoxSize / 2, emojiBoxSize, emojiBoxSize);
                                currentX += emojiBoxSize + 4;
                            } else {
                                // Fallback kalau gagal download: tetep render sbg teks biasa
                                ctx.font = `bold ${fontSize}px Arial, sans-serif`;
                                ctx.fillText(seg, currentX, y);
                                currentX += ctx.measureText(seg).width;
                            }
                        } else {
                            textBuffer += seg;
                        }
                    }
                    flushText();
                }

                // 4. Proses Ekspor File & Inject Efek Blur Menggunakan ImageMagick
                tempBratPng = `./brat_${Date.now()}.png`;
                tempBratWebp = `./brat_${Date.now()}.webp`;

                fs.writeFileSync(tempBratPng, canvas.toBuffer('image/png'));

                await new Promise((resolve, reject) => {
                    runImageMagick(`${tempBratPng} -gravity center -resize 512x512^ -extent 512x512 -blur 0x0.5 ${tempBratWebp}`, (err, stdout, stderr) => {
                        if (err) {
                            console.error("Gagal konversi brat ke webp:", stderr || err.message);
                            return reject(new Error(stderr?.trim() || err.message));
                        }
                        resolve();
                    });
                });

                await sock.sendMessage(remoteJid, { sticker: fs.readFileSync(tempBratWebp) }, { quoted: msg });
            } catch (e) {
                console.error("Error di !brat:", e);
                await sock.sendMessage(remoteJid, { text: `❌ Gagal memproses stiker brat.\n\n_Detail: ${e.message}_` }, { quoted: msg });
            } finally {
                if (tempBratPng && fs.existsSync(tempBratPng)) fs.unlinkSync(tempBratPng);
                if (tempBratWebp && fs.existsSync(tempBratWebp)) fs.unlinkSync(tempBratWebp);
            }
        }

        else if (budy === "!rvo") {
            if (!quotedMsg) return await sock.sendMessage(remoteJid, { text: "💡 *Cara Pakai:*\nReply pesan sekali lihat (View Once) terus ketik *!rvo*" });
            const viewOnce = quotedMsg.viewOnceMessageV2?.message || quotedMsg.viewOnceMessage?.message || quotedMsg.ephemeralMessage?.message?.viewOnceMessage?.message || quotedMsg.ephemeralMessage?.message?.viewOnceMessageV2?.message || (quotedMsg.imageMessage?.viewOnce ? quotedMsg : null) || (quotedMsg.videoMessage?.viewOnce ? quotedMsg : null);
            if (!viewOnce) return await sock.sendMessage(remoteJid, { text: "Gagal, Dit. Itu bukan pesan sekali lihat! 🗿" });
            try { await sock.sendMessage(remoteJid, { react: { text: "🕗", key: msg.key } }); } catch (e) { /* abaikan kalau react gagal */ }
            try {
                const type = Object.keys(viewOnce).find(key => key === 'imageMessage' || key === 'videoMessage');
                const media = viewOnce[type];
                const stream = await downloadContentFromMessage(media, type === 'imageMessage' ? 'image' : 'video');
                let buffer = Buffer.from([]);
                for await (const chunk of stream) { buffer = Buffer.concat([buffer, chunk]); }
                if (type === 'imageMessage') { await sock.sendMessage(remoteJid, { image: buffer, caption: "✅ Berhasil bongkar foto view once!" }, { quoted: msg }); }
                else { await sock.sendMessage(remoteJid, { video: buffer, caption: "✅ Berhasil bongkar video view once!" }, { quoted: msg }); }
                await sock.sendMessage(remoteJid, { react: { text: "✅", key: msg.key } });
            } catch (e) {
                try { await sock.sendMessage(remoteJid, { react: { text: "❌", key: msg.key } }); } catch (reactErr) { /* abaikan */ }
                await sock.sendMessage(remoteJid, { text: "❌ Media gagal diambil atau sudah kedaluwarsa." }, { quoted: msg });
            }
        }

        else if (budy === "!ban") {
            if (!isGroup) return await sock.sendMessage(remoteJid, { text: "❌ Fitur ini cuma bisa di grup, Dit!" });
            let users = msg.message.extendedTextMessage?.contextInfo?.mentionedJid || [];
            if (msg.message.extendedTextMessage?.contextInfo?.participant) {
                users.push(msg.message.extendedTextMessage.contextInfo.participant);
            }
            if (users.length === 0) return await sock.sendMessage(remoteJid, { text: "💡 *Cara Pakai:*\nTag orangnya atau reply chatnya terus ketik *!ban*" });
            try {
                await sock.groupParticipantsUpdate(remoteJid, users, "remove");
                await sock.sendMessage(remoteJid, { text: `✅ Berhasil kick ${users.length} target dari grup.` });
            } catch (err) {
                await sock.sendMessage(remoteJid, { text: "❌ Gagal kick! Pastikan bot udah jadi Admin di grup ini." });
            }
        }

        else if (budy === "!kickall") {
            if (!fromMe) return;
            if (!isGroup) return await sock.sendMessage(remoteJid, { text: "❌ Fitur ini cuma bisa di grup, Dit!" });
            try {
                const metadata = await sock.groupMetadata(remoteJid);
                const botJid = sock.user.id.replace(/:.*@/, '@');
                const targets = metadata.participants.filter(p => {
                    const isMe = p.id.replace(/:.*@/, '@') === botJid;
                    const isAdmin = p.admin === 'admin' || p.admin === 'superadmin';
                    return !isMe && !isAdmin;
                });
                if (targets.length === 0) return await sock.sendMessage(remoteJid, { text: "⚠️ Tidak ada member yang bisa dikick (semua admin)." });
                await sock.sendMessage(remoteJid, { text: `⏳ Mengkick ${targets.length} member...` });
                const chunkSize = 5;
                for (let i = 0; i < targets.length; i += chunkSize) {
                    const batch = targets.slice(i, i + chunkSize).map(p => p.id);
                    try { await sock.groupParticipantsUpdate(remoteJid, batch, "remove"); } catch (e) { console.error("Gagal kick batch:", e); }
                    await delay(2000);
                }
                await sock.sendMessage(remoteJid, { text: `✅ Selesai! ${targets.length} member berhasil dikick.` });
            } catch (err) { console.error("Gagal kickall:", err); await sock.sendMessage(remoteJid, { text: "❌ Gagal! Pastikan bot sudah jadi Admin di grup ini." }); }
        }

        else if (budy.startsWith("!hdtg")) {
            if (!isGroup) return await sock.sendMessage(remoteJid, { text: "❌ Cuma bisa dipakai di dalam grup!" });
            const teks = body.slice(6).trim();
            if (!teks) return await sock.sendMessage(remoteJid, { text: "💡 *Cara Pakai:*\nKetik *!hdtg [pesan]*" });
            try {
                const metadata = await sock.groupMetadata(remoteJid);
                const participants = metadata.participants.map(v => v.id);
                if (fromMe) {
                    await sock.sendMessage(remoteJid, { text: teks, edit: msg.key, mentions: participants });
                } else {
                    await sock.sendMessage(remoteJid, { text: teks, mentions: participants });
                }
            } catch (err) { console.error("Gagal hidetag:", err); }
        }

        else if (budy === "!tovn") {
            const isVideo = msg.message.videoMessage || quotedMsg?.videoMessage;
            if (!isVideo) return await sock.sendMessage(remoteJid, { text: "💡 *Cara Pakai:*\nReply videonya dulu!" });
            try { await sock.sendMessage(remoteJid, { react: { text: "🕗", key: msg.key } }); } catch (e) { /* abaikan kalau react gagal */ }
            try {
                const stream = await downloadContentFromMessage(isVideo, 'video');
                let buffer = Buffer.from([]);
                for await (const chunk of stream) { buffer = Buffer.concat([buffer, chunk]); }
                const inputName = `temp_${Date.now()}.mp4`;
                const outputName = `temp_${Date.now()}.vn.opus`;
                fs.writeFileSync(inputName, buffer);
                exec(`ffmpeg -i ${inputName} -vn -acodec libopus -ab 128k -ar 48000 ${outputName}`, async (err, stdout, stderr) => {
                    fs.unlinkSync(inputName);
                    if (!err) {
                        try {
                            await sock.sendMessage(remoteJid, { audio: fs.readFileSync(outputName), mimetype: 'audio/ogg; codecs=opus', ptt: true }, { quoted: msg });
                            await sock.sendMessage(remoteJid, { react: { text: "✅", key: msg.key } });
                        } catch (sendErr) {
                            console.error(sendErr);
                            await sock.sendMessage(remoteJid, { react: { text: "❌", key: msg.key } });
                        }
                        if (fs.existsSync(outputName)) fs.unlinkSync(outputName);
                    } else {
                        console.error("Gagal convert VN:", stderr || err.message);
                        await sock.sendMessage(remoteJid, { react: { text: "❌", key: msg.key } });
                        await sock.sendMessage(remoteJid, { text: "❌ Gagal mengonversi video ke VN." }, { quoted: msg });
                    }
                });
            } catch (e) {
                try { await sock.sendMessage(remoteJid, { react: { text: "❌", key: msg.key } }); } catch (reactErr) { /* abaikan */ }
                await sock.sendMessage(remoteJid, { text: "❌ Gagal mengonversi." }, { quoted: msg });
            }
        }

        else if (budy.startsWith("!tt")) {
            const url = body.slice(4).trim();
            if (!url) return await sock.sendMessage(remoteJid, { text: "💡 *Cara Pakai:*\nKetik *!tt [link tiktok]*" });
            try {
                const response = await axios.get(`https://www.tikwm.com/api/?url=${url}`);
                const data = response.data.data;
                if (data && data.play) {
                    await sock.sendMessage(remoteJid, { video: { url: data.play }, caption: "✅ Done!" }, { quoted: msg });
                } else {
                    await sock.sendMessage(remoteJid, { text: "❌ Video tidak ditemukan / private / link salah." }, { quoted: msg });
                }
            } catch (err) { await sock.sendMessage(remoteJid, { text: "❌ Gagal mengunduh video Tiktok." }); }
        }

        else if (budy.startsWith("!play")) {
            const query = body.slice(5).trim();
            if (!query) return await sock.sendMessage(remoteJid, { text: "💡 *Cara Pakai:*\nKetik *!play [judul lagu]*" }, { quoted: msg });

            try { await sock.sendMessage(remoteJid, { react: { text: "🕗", key: msg.key } }); } catch (e) { /* abaikan kalau react gagal */ }

            const name = `./play_${Date.now()}`;
            let audioPath = null;
            try {
                // 1. Cari & ambil metadata dulu (belum download) buat cek durasi & judul
                const metaRaw = await execFileP('yt-dlp', ['--dump-single-json', '--no-playlist', '--skip-download', '--default-search', 'ytsearch1', query]);
                const meta = JSON.parse(metaRaw);
                const entry = meta.entries ? meta.entries[0] : meta;
                if (!entry || !entry.webpage_url) throw new Error("Lagu gak ketemu.");

                const maxDurationSec = 15 * 60; // batas 15 menit biar gak berat & gak lama
                if (entry.duration && entry.duration > maxDurationSec) {
                    await sock.sendMessage(remoteJid, { react: { text: "❌", key: msg.key } });
                    return await sock.sendMessage(remoteJid, { text: `❌ "${entry.title}" kepanjangan (${Math.round(entry.duration / 60)} menit). Maksimal 15 menit ya.` }, { quoted: msg });
                }

                // 2. Download & extract audio-nya jadi mp3 (butuh ffmpeg, udah ada dari fitur !tovn)
                await execFileP('yt-dlp', ['-x', '--audio-format', 'mp3', '--audio-quality', '5', '--no-playlist', '-o', `${name}.%(ext)s`, entry.webpage_url]);

                audioPath = `${name}.mp3`;
                if (!fs.existsSync(audioPath)) throw new Error("File audio gagal dibuat.");

                await sock.sendMessage(remoteJid, {
                    audio: fs.readFileSync(audioPath),
                    mimetype: 'audio/mpeg',
                    ptt: false,
                    fileName: `${entry.title}.mp3`
                }, { quoted: msg });

                await sock.sendMessage(remoteJid, { react: { text: "✅", key: msg.key } });
            } catch (e) {
                console.error("Gagal !play:", e);
                try { await sock.sendMessage(remoteJid, { react: { text: "❌", key: msg.key } }); } catch (reactErr) { /* abaikan */ }
                await sock.sendMessage(remoteJid, { text: `❌ Gagal ambil lagu.\n\n_Detail: ${e.message}_` }, { quoted: msg });
            } finally {
                if (audioPath && fs.existsSync(audioPath)) fs.unlinkSync(audioPath);
            }
        }

        else if (budy === "!s") {
            const isImage = msg.message.imageMessage || quotedMsg?.imageMessage;
            if (!isImage) return await sock.sendMessage(remoteJid, { text: "💡 *Cara Pakai:*\nReply foto dengan caption *!s*" });
            try {
                const stream = await downloadContentFromMessage(isImage, 'image');
                let buffer = Buffer.from([]);
                for await (const chunk of stream) { buffer = Buffer.concat([buffer, chunk]); }
                const name = `s_${Date.now()}`;
                fs.writeFileSync(`${name}.png`, buffer);
                runImageMagick(`${name}.png -gravity center -resize 512x512^ -extent 512x512 ${name}.webp`, async (err) => {
                    fs.unlinkSync(`${name}.png`);
                    if (!err) {
                        try {
                            await sock.sendMessage(remoteJid, { sticker: fs.readFileSync(`${name}.webp`) });
                        } catch (sendErr) { console.error(sendErr); }
                        fs.unlinkSync(`${name}.webp`);
                    }
                });
            } catch (e) { await sock.sendMessage(remoteJid, { text: "❌ Gagal memproses stiker." }); }
        }

        else if (budy === "!toimg") {
            const isSticker = quotedMsg?.stickerMessage;
            if (!isSticker) return await sock.sendMessage(remoteJid, { text: "💡 *Cara Pakai:*\nReply stiker yang mau dijadikan foto!" });
            try {
                const stream = await downloadContentFromMessage(isSticker, 'sticker');
                let buffer = Buffer.from([]);
                for await (const chunk of stream) { buffer = Buffer.concat([buffer, chunk]); }
                const name = `./temp_${Date.now()}`;
                fs.writeFileSync(`${name}.webp`, buffer);

                if (isSticker.isAnimated) {
                    runImageMagick(`${name}.webp ${name}.mp4`, async (err) => {
                        fs.unlinkSync(`${name}.webp`);
                        if (!err) {
                            try { await sock.sendMessage(remoteJid, { video: fs.readFileSync(`${name}.mp4`) }, { quoted: msg }); } catch (uploadErr) {
                                await sock.sendMessage(remoteJid, { text: "❌ Gagal kirim berkas: Jaringan putus! 🌐" });
                            }
                            if (fs.existsSync(`${name}.mp4`)) fs.unlinkSync(`${name}.mp4`);
                        }
                    });
                } else {
                    runImageMagick(`${name}.webp ${name}.jpg`, async (err) => {
                        fs.unlinkSync(`${name}.webp`);
                        if (!err) {
                            try { await sock.sendMessage(remoteJid, { image: fs.readFileSync(`${name}.jpg`) }, { quoted: msg }); } catch (uploadErr) {
                                await sock.sendMessage(remoteJid, { text: "❌ Gagal kirim gambar: Jaringan putus! 🌐" });
                            }
                            if (fs.existsSync(`${name}.jpg`)) fs.unlinkSync(`${name}.jpg`);
                        }
                    });
                }
            } catch (e) { await sock.sendMessage(remoteJid, { text: "❌ Gagal total membongkar stiker." }); }
        }

        else if (budy.startsWith("!pin")) {
            const query = body.slice(4).trim();
            if (!query) return await sock.sendMessage(remoteJid, { text: "💡 *Cara Pakai:*\nKetik *!pin [keyword]*" }, { quoted: msg });

            try { await sock.sendMessage(remoteJid, { react: { text: "🕗", key: msg.key } }); } catch (e) { /* abaikan kalau react gagal */ }

            try {
                const res = await axios.get(`https://api.cuki.biz.id/api/search/pinterest`, {
                    params: { apikey: process.env.PINTEREST_APIKEY, query, type: "image" },
                    timeout: 20000
                });

                const results = (res.data?.data?.results || []).filter(item => item.image_url);
                if (!results.length) {
                    await sock.sendMessage(remoteJid, { react: { text: "❌", key: msg.key } });
                    return await sock.sendMessage(remoteJid, { text: `❌ Tidak ditemukan hasil untuk: ${query}` }, { quoted: msg });
                }

                // Ambil 4 gambar acak dari hasil biar variatif tiap dipanggil
                const picked = results.sort(() => Math.random() - 0.5).slice(0, 4);

                const mediaList = [];
                for (const item of picked) {
                    try {
                        const imgRes = await axios.get(item.image_url, { responseType: "arraybuffer", timeout: 15000 });
                        const buffer = Buffer.from(imgRes.data);
                        if (buffer.length < 1000) continue;
                        mediaList.push({ image: buffer });
                    } catch (e) { continue; }
                }

                if (mediaList.length === 0) {
                    await sock.sendMessage(remoteJid, { react: { text: "❌", key: msg.key } });
                    return await sock.sendMessage(remoteJid, { text: "❌ Gagal mengunduh gambar." }, { quoted: msg });
                }

                try {
                    // Bikin "opener" album dulu, baru isi tiap foto direlay sbg anggota album yg sama
                    const opener = generateWAMessageFromContent(
                        remoteJid,
                        {
                            messageContextInfo: { messageSecret: crypto.randomBytes(32) },
                            albumMessage: { expectedImageCount: mediaList.length, expectedVideoCount: 0 }
                        },
                        { userJid: jidNormalizedUser(sock.user.id), quoted: msg, upload: sock.waUploadToServer }
                    );
                    await sock.relayMessage(opener.key.remoteJid, opener.message, { messageId: opener.key.id });

                    for (const content of mediaList) {
                        const albumMsg = await generateWAMessage(opener.key.remoteJid, content, { upload: sock.waUploadToServer });
                        albumMsg.message.messageContextInfo = {
                            messageSecret: crypto.randomBytes(32),
                            messageAssociation: { associationType: 1, parentMessageKey: opener.key }
                        };
                        await sock.relayMessage(albumMsg.key.remoteJid, albumMsg.message, { messageId: albumMsg.key.id });
                    }
                } catch (albumErr) {
                    // Fallback kalau device/WA client gak support album: kirim satu-satu biasa
                    console.error("Gagal kirim album !pin, fallback satu-satu:", albumErr.message);
                    for (let i = 0; i < mediaList.length; i++) {
                        await sock.sendMessage(remoteJid, { image: mediaList[i].image, caption: i === 0 ? `📌 Hasil pencarian: *${query}*` : "" }, { quoted: msg });
                    }
                }

                await sock.sendMessage(remoteJid, { react: { text: "✅", key: msg.key } });
            } catch (e) {
                console.error("Gagal !pin:", e.message);
                try { await sock.sendMessage(remoteJid, { react: { text: "❌", key: msg.key } }); } catch (reactErr) { /* abaikan */ }
                await sock.sendMessage(remoteJid, { text: "❌ Gagal mencari di Pinterest. Server mungkin sedang bermasalah." }, { quoted: msg });
            }
        }

        else if (budy.startsWith("!cht")) {
            const args = body.slice(5).split("|");
            if (!args[0] || !args[1]) return await sock.sendMessage(remoteJid, { text: "💡 *Cara Pakai:*\n!cht nomor | pesan | jumlah spam" });
            const targetJid = args[0].trim().includes('@') ? args[0].trim() : `${args[0].trim()}@s.whatsapp.net`;
            const messageText = args[1].trim();
            const limit = parseInt(args[2]) || 1;
            try {
                for (let i = 0; i < limit; i++) {
                    await sock.sendMessage(targetJid, { text: messageText });
                    if (limit > 1) await delay(2500);
                }
                await sock.sendMessage(targetJid, { text: "pesan ini di kirim oleh bot 🚀" });
                await sock.sendMessage(remoteJid, { text: `✅ Sukses! ${limit} pesan spam terkirim.` }, { quoted: msg });
            } catch (err) { await sock.sendMessage(remoteJid, { text: `❌ Gagal mengirim.` }); }
        }
    });
}

function jalankanBot(nomor) {
    if (nomor) {
        startBot(nomor, (kode) => {
            console.log("\n========================================");
            console.log(`🔑 KODE PAIRING LU: ${kode}`);
            console.log("========================================\n");
        });
    } else {
        startBot();
    }
}

if (process.env.BOT_PHONE_NUMBER && process.env.BOT_PHONE_NUMBER.trim()) {
    // Nomor udah diset di .env, gak perlu nanya lagi
    jalankanBot(process.env.BOT_PHONE_NUMBER.trim());
} else {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question("📱 Masukkan nomor WhatsApp (contoh: 6281234567890, kosongkan buat scan QR): ", (jawaban) => {
        rl.close();
        jalankanBot(jawaban.trim());
    });
}
