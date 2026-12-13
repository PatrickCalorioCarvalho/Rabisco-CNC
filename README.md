# Rabisco CNC

Estúdio web para CNC com **GRBL**: desenhe formas, texto e circuitos, importe SVG e gere G-code para **caneta** (desenho) e **furação**. Feito para uma CNC caseira sem fim de curso, com **calibração assistida por software**, posicionamento da placa usando os próprios eixos e retomada de trabalho interrompido.

Backend em Python (FastAPI + WebSocket + pyserial) e interface em HTML/JS puro, sem build e sem dependências no navegador. Roda no PC ou num Raspberry Pi (Docker) e pode ser acessado de outro computador.

> **Segurança:** a máquina se move de verdade. Mantenha sempre a mão perto do botão de energia ou de uma parada de emergência, teste primeiro sem ferramenta (ou com a caneta no ar) e nunca deixe a CNC funcionando sem supervisão.

## O que faz

- **Desenho na placa:** pads, furos, trilhas, grade de pads, retângulo, círculo e polígono com **medidas editáveis** em mm (formas vazadas ou preenchidas), com encaixe em grade.
- **Texto com a caneta:** duas fontes de traço único (padrão e digital de 14 segmentos), com acentos do português, inclinação e altura da letra em mm.
- **Importar SVG:** caminhos, curvas, arcos, retângulos, círculos, polilinhas e `transform`. Vira traços de caneta e pode ser redimensionado, girado e movido.
- **G-code para caneta e furação**, com ordenação dos traços, estimativa de tempo e checagem dos limites antes de rodar.
- **Posição da placa na mesa:** leve a ponta aos cantos ① e ② com o jog; o app calcula origem e rotação e mostra a placa sobre a mesa. Há "Ir ao canto ①" e "Percorrer contorno" (sem tocar o papel).
- **Calibração assistida (sem fim de curso):** marque o mínimo e o máximo de cada eixo, aplique, e o zero da mesa fica no canto mínimo. Os limites valem no app e os cursos `$130-$132` são gravados no GRBL.
- **Sobreviver a desligar e ligar:** botões **Estacionar no canto mín/máx** e **⟲ Restaurar** (canto mín, canto máx ou centro) refazem a calibração sem marcar tudo de novo.
- **Acompanhar e retomar:** mostra a linha do G-code em execução e permite **retomar da linha N** depois de uma queda.
- **Jog, pausa e parada segura**, com status em tempo real.
- **Simuladores de GRBL** embutidos (1.1 e 0.9) para testar sem a máquina.
- **Acesso remoto** com senha (HTTP Basic) por rede local ou Tailscale.

## Hardware testado

Dremel CNC impressa em 3D com Arduino + **GRBL 0.9j** (CH340), motores de passo e caneta no lugar da fresa. O GRBL **1.1** também é detectado e usa `$J=` e cancelamento de jog. Outras CNCs com GRBL devem funcionar, mas só a configuração acima foi usada na prática.

## Instalação (Windows)

Requisitos: Python 3.10 ou mais novo e o driver USB do seu Arduino (CH340/FTDI).

```bat
python -m venv .venv
.venv\Scripts\pip install -r requirements.txt
iniciar.bat
```

O `iniciar.bat` abre `http://127.0.0.1:8000` e sobe o servidor. No navegador, escolha a porta (por exemplo `COM3`) e clique em **Conectar**.

Sem máquina por perto, escolha **SIM09** (simula GRBL 0.9) ou **SIM** (GRBL 1.1) na lista de portas.

### Linha de comando

```bash
python server.py --host 127.0.0.1 --port 8000
```

| Variável / opção | Função |
|---|---|
| `--host`, `--port` | Endereço e porta (padrão `127.0.0.1:8000`). |
| `CNC_PASSWORD` | Se definida, exige senha (qualquer usuário) no HTTP e no WebSocket. Obrigatória ao abrir para a rede. |

Para abrir para outros computadores da rede use o `iniciar_rede.bat` (pede a senha na hora) e libere a porta 8000 no firewall. **Nunca exponha a CNC à internet sem senha.**

## Docker / Raspberry Pi

Pensado para Linux com o Arduino no USB. A imagem é publicada no Docker Hub (`patrickcaloriocarvalho/rabisco-cnc`, para amd64 e arm64) pelo workflow em `.github/workflows/docker-publish.yml`.

Com o `docker-compose.yml` do repositório:

```bash
CNC_PASSWORD=suasenha docker compose pull      # baixa a imagem publicada
CNC_PASSWORD=suasenha docker compose up -d     # sobe o serviço
# ou construir localmente:  CNC_PASSWORD=suasenha docker compose up -d --build
```

Ou direto com `docker run` (ajuste a porta serial):

```bash
docker run -d --name rabisco-cnc --restart unless-stopped -p 8000:8000 \
  -e CNC_PASSWORD=suasenha --device=/dev/ttyUSB0 patrickcaloriocarvalho/rabisco-cnc:latest
```

Depois abra `http://IP-DO-PI:8000`. O `docker-compose.yml` libera só as portas seriais USB (CH340/FTDI e Arduino original). No Docker Desktop do Windows o USB **não** chega ao container; use o `iniciar.bat`. Para acessar de fora de casa, uma opção é o Tailscale.

**Publicação:** o workflow roda a cada push na `main` e em tags `v*`, e precisa dos segredos `DOCKERHUB_USERNAME` e `DOCKERHUB_TOKEN` no repositório. No Raspberry, use um sistema de **64 bits** (a imagem não tem build para arm 32 bits).

> A imagem ainda **não foi construída nem testada** em um Raspberry Pi: só a configuração do `docker-compose.yml` foi validada.

## Como usar (passo a passo)

1. **Conectar** e fazer o jog até os cantos da mesa.
2. **Calibrar:** com passo pequeno e velocidade baixa, leve cada eixo até cerca de 0,5 mm do batente e clique em **mín** e **máx** de X, Y e Z. Depois clique em **Aplicar**. O ponto mín de X/Y vira o zero da mesa.
3. **Zerar Z** com a ponta encostada na superfície do papel (**Zerar Z aqui**).
4. **Posicionar a placa:** marque os cantos ① e ② e confira com **Percorrer contorno**.
5. Na aba **Desenho**, crie o desenho (formas, texto, SVG, pads).
6. Em **Trabalho**, escolha caneta ou furação, ajuste Z alto/baixo e velocidades e clique em **Gerar G-code**. Confira o trajeto na aba **Mesa**.
7. Teste primeiro no ar (Z baixo igual ao Z alto) e depois **▶ Iniciar**.

A aba **Mesa** é só visualização; o desenho é feito na aba **Desenho**.

### Dicas para caneta

- **Largura da caneta** igual à ponta real (0,3 a 0,4 mm). O app compensa para a tinta final ter o tamanho nominal.
- Use uma caneta com **mola** no suporte, para acompanhar pequenas diferenças da superfície.
- Letras com menos de 5 mm de altura costumam empastar.

## Limitações e cuidados conhecidos

- **Sem fim de curso, a posição é perdida quando o Arduino reinicia.** Abrir a porta serial pode reiniciar placas com CH340 (comportamento do driver). Estacione num canto antes de desligar e use os botões de restaurar. Um **capacitor de 10 µF entre RESET e GND** no Arduino elimina o reset automático (retire-o para regravar o firmware).
- **Erros de escrita ("Write timeout")** em trabalhos longos costumam vir de cabo USB, ruído dos motores, alimentação ou economia de energia da USB. O app reenvia a linha que falhou e desiste só após várias falhas seguidas.
- Os limites de curso são verificados **no app** (o `$20` do GRBL fica desligado). O G-code enviado por outros meios não passa por essa checagem.
- O texto usa só fontes de traço único, em maiúsculas. Não importa fontes TTF.
- O SVG importado desenha **contornos**; preenchimentos, texto, imagens e `<use>` são ignorados.

## Estrutura

```
server.py           backend: serial/GRBL, simulador, WebSocket, autenticação
web/index.html      interface (canvas, calibração, jog, trabalho)
web/gen.js          geometria, fontes de texto, parser de SVG e gerador de G-code
iniciar.bat         abre o app no Windows (localhost)
iniciar_rede.bat    abre o app para a rede, com senha
Dockerfile, docker-compose.yml, requirements.txt
.github/workflows/docker-publish.yml   publica a imagem no Docker Hub
```

O `gen.js` funciona no navegador e no Node, o que facilita testar a geração de G-code sem a interface.

## Ideias futuras

- Importar imagem e tracejar as bordas.
- Importar Gerber/Excellon, fresar isolação de trilhas e nivelar a mesa (autolevel).
- Controle físico com ESP32 e joystick de 5 direções.
- Fim de curso de verdade (`$21`/`$22`, `$H`) para tirar a dependência da calibração manual.
- Câmera para alinhamento por marcas na placa.

## Licença

Defina uma licença antes de publicar (por exemplo MIT).
