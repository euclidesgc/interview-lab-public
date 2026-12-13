// Retratos fixos dos avatares (PNG 960x540, 16:9, busto com o mesmo enquadramento do quadro 3D da
// chamada e o fundo do `.interviewer-tile`). Usados pela escolha do elenco no lobby e, na etapa 7,
// como imagem parada no lugar do avatar 3D. Os PNG saem dos VRM: para gerar de novo (modelo novo ou
// enquadramento do AvatarRig mudou), `npm run avatar-portraits`. Para recortar, `object-fit: cover`.

import type { AvatarId } from '../../../shared/avatars';
import ember from './ember.png';
import nova from './nova.png';

export const AVATAR_PORTRAITS: Readonly<Record<AvatarId, string>> = Object.freeze({ ember, nova });
