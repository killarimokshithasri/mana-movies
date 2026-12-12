import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { get, UPLOAD_DIR } from './db.js';
import { createMovie, updateMovie } from './movies.js';
import { enqueue } from './jobs.js';
import { logEvent } from './logs.js';

const SEED_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'seed');

/**
 * Adds the bundled sample movies on first boot so the public library and the
 * video player can be tried immediately.
 *
 * Rules: only when the library is completely empty (real uploads always win),
 * files are small generated clips shipped in the repository, and the seed can
 * be turned off with SEED_SAMPLES=false.
 */
export function seedSampleMovies() {
  if (String(process.env.SEED_SAMPLES || '').toLowerCase() === 'false') return 0;

  try {
    const existing = get('SELECT COUNT(*) AS count FROM movies');
    if (Number(existing?.count || 0) > 0) return 0;
  } catch {
    return 0;
  }

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(SEED_DIR, 'movies.json'), 'utf8'));
  } catch {
    logEvent('warn', 'seed.unavailable', 'Sample movies are not bundled in this build.', {});
    return 0;
  }

  const items = Array.isArray(manifest?.movies) ? manifest.movies : [];
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });

  let seeded = 0;
  for (const item of items) {
    try {
      const row = createMovie({
        title: item.title,
        description: item.description,
        release_year: item.year,
        language: item.language,
        genre: item.genre,
        director: item.director,
        cast_list: item.cast,
        duration: item.duration,
        status: 'published'
      });

      const videoName = `${row.id}-video-${crypto.randomBytes(4).toString('hex')}.mp4`;
      const posterName = `${row.id}-poster-${crypto.randomBytes(4).toString('hex')}.jpg`;
      const videoTarget = path.join(UPLOAD_DIR, videoName);
      // Boot-time copy of a ~200KB bundled clip, not part of the upload path.
      fs.copyFileSync(path.join(SEED_DIR, item.video), videoTarget);
      fs.copyFileSync(path.join(SEED_DIR, item.poster), path.join(UPLOAD_DIR, posterName));

      const size = fs.statSync(videoTarget).size;
      const sha256 = crypto.createHash('sha256').update(fs.readFileSync(videoTarget)).digest('hex');

      updateMovie(row.id, {
        poster_file: posterName,
        poster_mime: 'image/jpeg',
        video_file: videoName,
        video_mime: 'video/mp4',
        video_size: size,
        video_sha256: sha256,
        video_verified: 1,
        video_duration: item.seconds || null
      });

      enqueue('probe-video', { movieId: row.id, fileName: videoName, size });
      seeded += 1;
    } catch (err) {
      logEvent('error', 'seed.failed', `Could not add sample movie "${item.title}": ${err.message}`, {});
    }
  }

  if (seeded) logEvent('info', 'seed.done', `Added ${seeded} sample movie(s).`, {});
  return seeded;
}
