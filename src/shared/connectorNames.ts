// Nomes do conector MCP no Claude Code. O servidor escolhe um pela URL pública (`serverNameFor`) e o
// navegador lê o escolhido no status do conector: é assim que a interface sabe se roda na nuvem ou na
// máquina do aluno.

export const SERVER_NAME = 'interview-lab';
/** Nome do conector quando o servidor roda na máquina do aluno: o local e o site publicado convivem no Claude Code. */
export const LOCAL_SERVER_NAME = 'interview-lab-local';
