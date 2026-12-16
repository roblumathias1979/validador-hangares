// Escolhe o adaptador do sistema de estacionamento de um pátio.
// Campo `sistema` em config/hangares.json; ausente = "validpark" (todos os
// pátios existentes, nenhum precisa mudar).
const SISTEMAS = ['validpark', 'parco'];

function sistemaDe(hangar) {
  const s = String((hangar && hangar.sistema) || 'validpark').trim().toLowerCase();
  if (!SISTEMAS.includes(s)) {
    throw new Error(`Sistema "${s}" desconhecido no pátio "${hangar && hangar.id}" (válidos: ${SISTEMAS.join(', ')}).`);
  }
  return s;
}

function adaptador(hangar) {
  const s = sistemaDe(hangar);
  return s === 'validpark' ? null : require(`./${s}`);
}

module.exports = { SISTEMAS, sistemaDe, adaptador };
