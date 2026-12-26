/**
 * Dumps the tamagotchi's string art as JSON so the README images can be
 * rendered from the same source the app draws from — a picture generated any
 * other way would drift the moment the art changed.
 *
 * Run: npx tsx scripts/dump-art.ts > <somewhere>.json
 */
import { STAGES, STAGE_ART, TAMAGOTCHI_PALETTE } from '../src/renderer/tamagotchi.js'

const out = {
  palette: TAMAGOTCHI_PALETTE,
  stages: STAGES.map((stage) => ({
    stage,
    displayName: STAGE_ART[stage].displayName,
    idle: STAGE_ART[stage].idle[0],
    cultivate: STAGE_ART[stage].cultivate[0],
  })),
}

process.stdout.write(JSON.stringify(out, null, 2))
