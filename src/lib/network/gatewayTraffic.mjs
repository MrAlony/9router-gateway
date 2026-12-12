export function validGatewayTrafficPercent(value) {
  return Number.isInteger(value) && value >= 0 && value <= 100;
}

export function createGatewayTrafficSelector() {
  let previousPercent;
  let credit = 0;
  return (configuredPercent) => {
    const percent = validGatewayTrafficPercent(configuredPercent) ? configuredPercent : 100;
    if (percent !== previousPercent) {
      previousPercent = percent;
      credit = 0;
    }
    credit += percent;
    if (credit < 100) return false;
    credit -= 100;
    return true;
  };
}
