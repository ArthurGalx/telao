# Telão

Site simples pra transmitir jogo, tela ou uma guia do Chrome pros amigos.
A ideia é usar junto com o Discord: a voz fica no Discord e o vídeo fica aqui.

O vídeo vai direto do PC de quem transmite pro PC de cada amigo (WebRTC).
O servidor só serve pra conectar as pessoas, então ele é leve e barato.

## Como usar

1. Abra o site e crie uma sala.
2. Clique em **Copiar link** e mande no Discord.
3. Clique em **Transmitir** e escolha o que mostrar:
   - **Guia do Chrome**: pra vídeo ou site. Deixe marcado **"Compartilhar áudio da guia"**.
   - **Janela**: pra jogo. Marque **"Compartilhar também o áudio do app"** pra ir o som só do jogo.
   - **Tela inteira**: vai sem som (veja abaixo).
4. Quem está na sala começa a assistir sozinho. Mais de uma pessoa pode transmitir ao mesmo tempo.
5. Quer mostrar a cara? Clique em **Ligar câmera** e escolha ao lado onde ela aparece:
   - **Câmera recortada na tela de alguém**: tira o fundo e coloca você em cima da tela de quem está transmitindo, tipo streamer. Várias pessoas podem aparecer na mesma tela. Pra recortar a sua câmera precisa de Chrome ou Edge.
   - **Câmera em quadrado separado**: a câmera aparece numa janela própria.
6. Qualquer um pode **arrastar** as pessoas recortadas pela tela e **mudar o tamanho** (rodinha do mouse ou o cantinho laranja). Todo mundo vê a mesma posição.

### Dicas

- **Jogo aparecendo preto:** coloque o jogo em "tela cheia sem bordas" (borderless).
- **Som:** vai só o som da **guia** ou do **programa** compartilhado (o jogo). O som do PC inteiro é sempre bloqueado, porque levaria junto as vozes do Discord e todo mundo ouviria eco. Por isso tela inteira vai sem som. Se o Chrome não conseguir pegar o som só do jogo (Windows antigo ou Chrome desatualizado), a janela também vai sem som e aparece um aviso.
- **Visualização:** na barra da direita dá pra escolher **Grade** ou **Tela grande** (uma janela grande e as outras pequenas do lado) e esconder a sua própria prévia.
- **Qualidade:** quanto mais alta, mais upload por pessoa assistindo: Leve (480p) até 1,2 Mbps, Normal (720p) até 2,5 Mbps, Fluida (720p 60fps) até 4 Mbps, Alta (1080p) até 5 Mbps e Máxima (1080p 60fps) até 8 Mbps. A janela de quem transmite mostra o que está saindo de verdade e se está "limitado pelo PC" ou "pela internet": se aparecer isso, baixe um nível.
- **Quantas pessoas:** como quem transmite manda o vídeo pra cada amigo separado, funciona bem até umas 4 ou 5 pessoas assistindo.
- **Celular:** dá pra assistir. Pra transmitir, só no computador (Chrome ou Edge).

## Rodar no seu PC

Precisa do [Node.js](https://nodejs.org) 18 ou mais novo.

```bash
npm install
npm start
```

Abra http://localhost:3000. Assim só funciona na sua rede. Pros amigos acessarem, coloque o site online (abaixo).

## Colocar online (Render, grátis)

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/ArthurGalx/telao)

1. Clique no botão acima e entre no Render com o GitHub.
2. Clique em **Deploy Blueprint**. As configurações já vêm prontas do arquivo `render.yaml`.
3. Espere uns 2 minutos. O Render te dá um link `https://....onrender.com`. Esse é o link do site.

No plano grátis, o site "dorme" depois de um tempo sem uso. A primeira visita depois disso demora uns 30 a 60 segundos pra abrir.

## Amigo que não consegue conectar

Se a janela ficar em "Não conectou", a internet daquele amigo bloqueia conexão direta. Isso é comum em 4G e algumas operadoras.
A solução é um servidor TURN. Dá pra criar um grátis no [Metered](https://www.metered.ca/stun-turn) e colocar estas variáveis de ambiente no Render:

| Variável    | Exemplo                                                        |
|-------------|----------------------------------------------------------------|
| `TURN_URL`  | `turn:global.relay.metered.ca:80,turns:global.relay.metered.ca:443?transport=tcp` |
| `TURN_USER` | usuário que o site do TURN te der                              |
| `TURN_PASS` | senha que o site do TURN te der                                |

## Arquivos

- `server.js`: servidor (entrega o site e conecta as pessoas da sala)
- `public/index.html`, `public/style.css`, `public/app.js`: o site
- `public/vendor/mediapipe/` e `public/models/`: biblioteca do Google (MediaPipe, licença Apache 2.0) que recorta o fundo da câmera. Só é baixada por quem liga a câmera recortada.
