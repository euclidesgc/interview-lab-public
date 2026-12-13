# Símbolo do Interview Lab

Dois balões de conversa sobre um quadrado verde-petróleo escuro. Os SVGs são a fonte; todo o resto é
gerado a partir deles.

## Cores

| Cor | Hex | Uso |
| --- | --- | --- |
| Petróleo escuro | `#16343a` | fundo do símbolo, pontos do balão, `theme-color` do site |
| Gelo | `#e8f4f2` | balão da frente (o que fala) |
| Verde-água | `#3fbf9f` | balão de resposta |

## Arquivos

| Arquivo | Para quê |
| --- | --- |
| `symbol.svg` | Mestre: quadrado de cantos arredondados com os dois balões. Use este sempre que der. |
| `symbol-maskable.svg` | Fundo cobrindo tudo e balões dentro da zona segura de 80%: ícone "maskable" (Android/PWA) e base do `apple-touch-icon`. |
| `symbol-transparent.svg` | Só os balões, sem o quadrado, nas cores originais. |
| `symbol-mono-dark.svg` | Uma cor só (`#e8f4f2`), para fundos escuros. Pontos e o contorno do balão da frente ficam vazados. |
| `symbol-mono-light.svg` | Uma cor só (`#16343a`), para fundos claros. |
| `png/symbol-<tamanho>.png` | 16, 32, 48, 64, 128, 180, 192, 256, 512 e 1024 px, com transparência nos cantos. |
| `png/symbol-maskable-512.png`, `png/symbol-transparent-512.png` | As variantes acima em 512 px. |
| `webp/symbol-<512\|1024>-<q90\|q75\|lossless>.webp` | WebP em duas qualidades e sem perda, para páginas e documentos. |
| `jpg/symbol-1024-<q90\|q75>.jpg` | Sobre fundo branco, para onde não aceita transparência. |
| `favicon.ico` | 16, 32 e 48 px num arquivo só (navegadores antigos, atalhos do Windows). |

O site serve as cópias de `src/web/public/` (`favicon.svg`, `favicon.ico`, `apple-touch-icon.png`,
`icon-192.png`, `icon-512.png`, `icon-maskable-512.png` e `site.webmanifest`).

## Como regenerar

Depois de mudar um SVG:

```bash
npm run brand:build
```

O script (`scripts/build-brand.mjs`) rasteriza com o Chrome instalado na máquina, em modo headless
(defina `CHROME_PATH` se ele não estiver no lugar padrão do macOS), e reescreve todos os PNG, WebP, JPEG,
o `favicon.ico` e os ícones de `src/web/public/`. O `site.webmanifest` é escrito à mão.
