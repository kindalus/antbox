# Estratégia de Conversão Imediata de Documentos para Markdown (AI-Ready)

## Contexto

Quando o Antbox tem IA configurada, os documentos que entram na plataforma são imediatamente convertidos para Markdown (com *frontmatter* YAML dos metadados) e o seu conteúdo fica reservado para tarefas relacionadas com LLMs e pesquisa.

No estado atual do código, este fluxo é orquestrado pelo `RAGService` (`src/application/ai/rag_service.ts`) e formatado por `node_markdown.ts` (`src/application/nodes/node_markdown.ts`):

- Eventos `NodeCreatedEvent` e `NodeUpdatedEvent` (quando `size` ou `mimetype` mudam) colocam o nó numa `IndexingQueue` assíncrona por tenant.
- Para mimetypes suportados, o texto é extraído via `OCRProvider` (ex.: `GeminiOCRProvider` ou `TextOCRProvider`).
- O resultado é persistido como Markdown canónico (`toEmbeddingMarkdown`) + `searchBody` via `repository.saveContent`, seguido da geração de embeddings.
- Consumidores a jusante (ex.: `PropertyExtractionService` a ouvir `EmbeddingCreatedEvent`, pesquisa full-text, RAG e agentes) reutilizam esse conteúdo já extraído.

---

## Avaliação: Faz sentido?

**Sim, faz bastante sentido como padrão arquitetural base ("extract once, use many times").** Para uma plataforma de gestão de conteúdo *API-first* com IA integrada, manter uma representação canónica em Markdown por documento resolve vários problemas estruturais de uma só vez.

Ainda assim, há *trade-offs* reais em termos de custo, fidelidade e acoplamento que convém endereçar à medida que a plataforma escala.

---

## Pontos Fortes

1. **Extrair uma vez, consumir várias**
   Um único passo de conversão alimenta múltiplos consumidores sem repetir OCR nem parsing de binários:
   - pesquisa full-text (`searchBody`);
   - embeddings e pesquisa semântica (`RAGService`);
   - extração automática de propriedades e *aspects* (`PropertyExtractionService`);
   - leitura de conteúdo por agentes de IA.

2. **Markdown + YAML frontmatter como língua franca de LLMs**
   Preserva a hierarquia documental (títulos, listas, tabelas) com muito menos ruído do que HTML/XML e menos custo de tokens do que JSON verboso. O *frontmatter* YAML entrega imediatamente os metadados do nó no mesmo bloco de contexto.

3. **Zero *cold start* no momento da interação**
   Como a conversão corre em *background* via eventos na ingestão, o upload mantém-se rápido e os agentes não ficam bloqueados vários segundos à espera de OCR quando o utilizador faz uma pergunta sobre um conjunto de documentos.

---

## Riscos e Trade-offs

1. **Custo em documentos "frios" (*eager* vs. *lazy*)**
   Converter *tudo* imediatamente através de um LLM multimodal (`GeminiOCRProvider`) pode gerar custos elevados e esgotar *rate limits* em arquivos históricos, anexos irrelevantes ou importações em massa que nunca serão tocados por um LLM.

2. **Usar LLM para formatos com extração determinística**
   Ficheiros que já contêm texto nativo (PDFs pesquisáveis, DOCX, CSV, HTML, JSON, texto simples) não precisam de passar por um modelo multimodal. Um parser determinístico local é gratuito, mais rápido e elimina o risco de alucinação na transcrição. O OCR via LLM traz maior retorno em PDFs digitalizados, imagens e layouts complexos.

3. **Perda de informação visual e espacial**
   Markdown é excelente para texto corrido e tabelas simples, mas perde fidelidade em plantas, diagramas, assinaturas, carimbos, caixas de seleção ou faturas com layouts ambíguos. O Markdown deve ser tratado como uma **representação derivada**, nunca como substituto absoluto do ficheiro original quando uma tarefa precisa de visão.

4. **Qualidade do Markdown e fidelidade do prompt**
   O prompt atual em `src/adapters/ocr/gemini_ocr_provider.ts` pede *"Extract all text content from this document or image. Return only the extracted text, preserving structure where possible."* Se o objetivo é produzir Markdown fiável para consumo por LLMs, o prompt deve pedir explicitamente Markdown estruturado (cabeçalhos, listas, tabelas).

5. **Documentos muito longos e granularidade de embeddings**
   Guardar o Markdown completo é ótimo como fonte textual do nó, mas gerar um único embedding sobre um documento de dezenas ou centenas de páginas dilui a semântica e pode atingir limites de contexto. Para RAG de alta qualidade, o Markdown completo serve de base para *chunking* posterior.

---

## Recomendações de Evolução

- **Pipeline de extração em duas camadas**:
  1. **Extração determinística/local** para todos os formatos com texto nativo (custo zero, rápida, fiel).
  2. **OCR multimodal (LLM ou motor dedicado)** apenas para imagens, PDFs sem camada de texto ou casos em que seja explicitamente pedido.
- **Políticas de âmbito (*eager* vs. *on-demand*)**:
  Permitir configurar por tenant, pasta, *aspect*, mimetype ou limite de tamanho que documentos são convertidos imediatamente na chegada e quais ficam em modo *lazy* (convertidos apenas quando uma tarefa de IA ou pesquisa precisar deles).
- **Tratar o Markdown como derivado regenerável**:
  Registar proveniência mínima da extração (extrator/modelo e versão do conteúdo) para permitir reprocessamento seletivo quando os modelos ou parsers melhorarem, mantendo o binário original sempre acessível para tarefas multimodais.
- **Desacoplar a conversão para Markdown do `RAGService` (se crescer em responsabilidades)**:
  À medida que mais serviços dependem do Markdown (extração de propriedades, agentes, resumos, pesquisa), pode fazer sentido promover a geração/gestão do Markdown a um serviço próprio de ingestão textual, com o `RAGService` a consumir esse derivado para gerar embeddings (e eventualmente *chunks*).
